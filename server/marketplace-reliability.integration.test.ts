import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { registerClerkAccountRoutes } from "./clerk-account-routes";
import { eq } from "drizzle-orm";
import { bookings, notificationEvents, services, timeSlots, users, vehicles } from "@shared/schema";
import { ADD_ONS } from "@shared/add-ons";
import { cancelBooking } from "./booking-cancellation";
import { bookingDurations } from "./booking-duration";
import { db, pool } from "./db";
import { attachNativePaymentIntent, createBookingFromQuote, createNativeQuote, markNativeBookingPaid, refundReferralCreditsForFailedPayment } from "./native-payment-contract";
import { storage } from "./storage";
import { requireLocalIntegrationDatabase } from "./test/isolated-integration";

requireLocalIntegrationDatabase();
try {
  await storage.initialize();
  const ddl = await readFile(new URL("../migrations/0014_scheduled_duration.sql", import.meta.url), "utf8");
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("CREATE TEMP TABLE bookings(id int); CREATE TEMP TABLE booking_quotes(id int)");
    await connection.query("INSERT INTO bookings VALUES (71); INSERT INTO booking_quotes VALUES (72)");
    await connection.query("SAVEPOINT before_duration");
    await connection.query(ddl);
    await connection.query(ddl);
    assert.deepEqual((await connection.query("SELECT * FROM bookings")).rows, [{id:71, scheduled_duration_minutes:null}]);
    assert.deepEqual((await connection.query("SELECT * FROM booking_quotes")).rows, [{id:72, scheduled_duration_minutes:null}]);
    await connection.query("ROLLBACK TO before_duration");
    assert.deepEqual((await connection.query("SELECT * FROM bookings")).rows, [{id:71}]);
    assert.deepEqual((await connection.query("SELECT * FROM booking_quotes")).rows, [{id:72}]);
  } finally {
    await connection.query("ROLLBACK");
    connection.release();
  }
  // Two verified requests can both miss the user before either INSERT. Real
  // PostgreSQL and the production route must converge on the same local user.
  const authApp = express();
  let arrivals = 0;
  let bothArrived: () => void = () => {};
  let barrier: Promise<void>;
  registerClerkAccountRoutes(authApp, {
    verifyToken: async token => ({sub: token}),
    getClerkUser: async () => ({firstName:"Synthetic", lastName:"QA", emailAddresses:[], phoneNumbers:[]}),
    getUserByUsername: async username => {
      const row = await storage.getUserByUsername(username);
      if (!row && arrivals < 2) {
        if (++arrivals === 2) bothArrived();
        await barrier;
      }
      return row;
    },
    createUser: input => storage.createUser(input),
  });
  // Stub only the session handoff. This test exercises user initialization after verification.
  authApp.request.logIn = authApp.request.login = function (this: express.Request, user: Express.User, callback: unknown) {
    this.user = user;
    if (typeof callback === "function") callback(null);
  } as typeof authApp.request.login;
  const authServer = authApp.listen(0, "127.0.0.1");
  try {
    await once(authServer, "listening");
    const host = authServer.address();
    assert.ok(host && typeof host === "object");
    for (let i = 0; i < 8; i++) {
      arrivals = 0;
      barrier = new Promise(resolve => { bothArrived = resolve; });
      const subject = "user_synthetic_first_" + i;
      const signIn = () => fetch(`http://127.0.0.1:${host.port}/api/auth/clerk-sync`, {
        method: "POST", headers: {authorization: "Bearer " + subject},
      });
      const responses = await Promise.all([signIn(), signIn()]);
      assert.deepEqual(responses.map(r => r.status), [200, 200]);
      const [first, second] = await Promise.all(responses.map(r => r.json()));
      assert.equal(first.id, second.id);
      const local = await db.select().from(users).where(eq(users.username, "clerk_" + subject));
      assert.equal(local.length, 1);
      assert.equal(local[0].isAdmin, false);
      assert.equal(local[0].isProvider, false);
    }
  } finally {
    authServer.closeAllConnections();
    await new Promise<void>(resolve => authServer.close(() => resolve()));
  }
  console.log("PASS eight new synthetic identities, sixteen overlapping authenticated account initializations");
  const [owner, next, provider] = await db.insert(users).values(["owner", "next", "pro"].map(name => ({
    username: "reliability_" + name, password: "synthetic", isProvider: name === "pro",
  }))).returning();
  const [car, otherCar] = await db.insert(vehicles).values([owner, next].map(person => ({
    userId: person.id, make: "Synthetic", model: "Local", year: 2025,
  }))).returning();
  const [slot] = await db.insert(timeSlots).values({date: "2099-01-15", startTime: "11:00", endTime: "12:00", maxBookings: 1, isPublished: true, isAvailable: true}).returning();
  const catalog = await db.select().from(services);
  const wash = catalog.find(s => s.name === "Essential Wash")!;
  const detail = catalog.find(s => s.name === "Refresh Detail")!;
  assert.equal(wash.duration, 30);
  assert.equal(detail.duration, 90);
  const address = "41 Synthetic Lane, Gilbert, AZ 85234";
  const quote = (user = owner, vehicle = car, service = wash, addOnIds: string[] = []) =>
    createNativeQuote(user.id, randomUUID(), {vehicleId: vehicle.id, serviceId: service.id, fulfillmentMode: "scheduled",
      serviceLocation: address, serviceLocationType: "home", date: slot.date, time: slot.startTime, timeSlotId: slot.id, addOnIds});
  const slotCount = async () => (await storage.getTimeSlotById(slot.id))!.currentBookings;
  const challenger = await quote(next, otherCar);
  const q = await quote();
  assert.equal(q.scheduledDurationMinutes, 30);
  const paid = await createBookingFromQuote(owner.id, q.id, randomUUID());
  const intent = "pi_local_verified_contract";
  await attachNativePaymentIntent(paid.id, randomUUID(), intent);
  // A previous status reader saw no intent. It cannot release the newly attached hold.
  await refundReferralCreditsForFailedPayment(paid.id, "payment_expired", null);
  assert.equal(await slotCount(), 1);
  await markNativeBookingPaid(paid.id, intent);
  await db.update(bookings).set({providerId: provider.id, providerEarnings: 2535, tipAmount: 0}).where(eq(bookings.id, paid.id));
  const key = randomUUID();
  const [a, b, contender] = await Promise.all([
    cancelBooking(paid.id, {customerId: owner.id}), cancelBooking(paid.id, {admin: true}),
    createBookingFromQuote(next.id, challenger.id, key).then(row => row, error => {
      assert.equal(error.code, "TIME_SLOT_UNAVAILABLE"); return undefined;
    }),
  ]);
  assert.equal(Number(a.newlyCancelled) + Number(b.newlyCancelled), 1);
  const replacement = contender ?? await createBookingFromQuote(next.id, challenger.id, key);
  assert.equal(await slotCount(), 1);
  const replay = await markNativeBookingPaid(paid.id, intent);
  assert.equal(replay?.newlyPaid, false);
  const cancelled = (await storage.getBookingById(paid.id))!;
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.currentStage, "cancelled");
  assert.equal(cancelled.isPaid, true); assert.equal(cancelled.paymentStatus, "completed");
  assert.equal(cancelled.providerEarnings, 2535); assert.equal(cancelled.amount, 3900);
  assert.equal(cancelled.stripeSessionId, intent); assert.equal(cancelled.tipAmount, 0);
  assert.ok(cancelled.slotReservationReleasedAt);
  assert.ok((await storage.getAdminDispatchBookings(true)).some(row => row.id === paid.id));
  assert.ok(!(await storage.getAdminDispatchBookings()).some(row => row.id === paid.id));
  const events = await db.select().from(notificationEvents).where(eq(notificationEvents.bookingId, paid.id));
  assert.equal(events.filter(event => event.eventType === "provider.job_cancelled").length, 1);
  // Repair an already-cancelled historical hold without taking the replacement's slot.
  await db.update(bookings).set({slotReservationReleasedAt: null}).where(eq(bookings.id, paid.id));
  await cancelBooking(paid.id, {repairCancelled: true}); assert.equal(await slotCount(), 1);
  await cancelBooking(replacement.id, {repairCancelled: true});
  assert.equal((await storage.getBookingById(replacement.id))?.status, "awaiting_payment");
  await Promise.all([cancelBooking(replacement.id, {customerId: next.id}), cancelBooking(replacement.id, {admin: true})]);
  assert.equal(await slotCount(), 0);
  await assert.rejects(attachNativePaymentIntent(replacement.id, randomUUID(), "pi_late"), {code: "BOOKING_CANCELLED"});

  const extra = ADD_ONS[0];
  const detailQuote = await quote(owner, car, detail, [extra.id]);
  assert.equal(detailQuote.scheduledDurationMinutes, detail.duration + extra.durationMinutes);
  const detailJob = await createBookingFromQuote(owner.id, detailQuote.id, randomUUID());
  await db.update(services).set({duration: 115}).where(eq(services.id, detail.id));
  await db.update(bookings).set({status: "completed", serviceDuration: 12, endTime: new Date().toISOString(),
    timeAdjustments: [{selected: true, minutes: 10}, {selected: false, minutes: 40}]}).where(eq(bookings.id, detailJob.id));
  assert.equal((await bookingDurations([detailJob.id])).get(detailJob.id), detail.duration + extra.durationMinutes + 10);
  assert.equal((await bookingDurations([detailJob.id], false)).get(detailJob.id), detail.duration + extra.durationMinutes);
  assert.equal((await storage.getBookingById(detailJob.id))?.serviceDuration, 12);
  const legacy = await db.insert(bookings).values({userId:owner.id, serviceId: wash.id, priceTier:"basic", status:"completed", serviceDuration:3,
    timestamp:new Date().toISOString(), serviceLocation:address, serviceLocationType:"home", addOns:[extra]}).returning();
  assert.equal((await bookingDurations([legacy[0].id])).get(legacy[0].id), wash.duration + extra.durationMinutes);
  await db.update(bookings).set({status:"confirmed", isPaid:true}).where(eq(bookings.id,detailJob.id));
  await db.update(timeSlots).set({date:"2000-01-01"}).where(eq(timeSlots.id,slot.id));
  await assert.rejects(cancelBooking(detailJob.id,{customerId:owner.id}), {code:"CANCELLATION_CUTOFF"});
  await cancelBooking(detailJob.id,{admin:true});
  console.log("PASS paid/unpaid cancellation, contention, late-payment protection, historical repair, admin history, policy, payout and duration snapshots");
} finally {
  await pool.end();
}
