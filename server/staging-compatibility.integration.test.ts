import { requireLocalIntegrationDatabase } from "./test/isolated-integration";
requireLocalIntegrationDatabase();
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import { db, pool } from "./db";
import { storage } from "./storage";
import { bookings, notificationEvents, providerApplications, providerApplicationSetup, services, timeSlots, users, vehicles } from "@shared/schema";
import { attachNativePaymentIntent, confirmZeroAmountBooking, createBookingFromQuote, createNativeQuote, markNativeBookingPaid, redeemFreeWashCreditBooking } from "./native-payment-contract";
import { cancelBooking } from "./booking-cancellation";
import { registerRoutes } from "./routes";
import { rateGarageVisit } from "./garage-aftercare";

let server: ReturnType<typeof registerRoutes> | undefined;
try {
  await storage.initialize();
  const [customer] = await db.insert(users).values({ username: "clerk_compat_customer", password: "synthetic", referralCreditBalanceCents: 500, freeWashCredits: 1 }).returning();
  const [other] = await db.insert(users).values({ username: "clerk_compat_other", password: "synthetic" }).returning();
  async function approvedProvider(handle: string) {
    const [provider] = await db.insert(users).values({
      username: `clerk_compat_${handle}`, password: "synthetic", name: "Test Pro", isProvider: true,
      currentStatus: "online", lastHeartbeatAt: new Date(),
    }).returning();
    const now = new Date().toISOString();
    const [approved] = await db.insert(providerApplications).values({
      userId: provider.id, applicationStatus: "active_provider", availableWeekdays: true, availableWeekends: true,
      createdAt: now, updatedAt: now,
    }).returning();
    await db.insert(providerApplicationSetup).values({
      userId: provider.id, applicationId: approved.id, serviceAreaRegion: "Gilbert", serviceAreaZipCodes: ["85296"],
      maxTravelRadius: 15, serviceAreaConfirmedAt: now, createdAt: now, updatedAt: now,
    });
    return provider;
  }
  const provider = await approvedProvider("provider");
  const rival = await approvedProvider("rival");
  const [vehicle] = await db.insert(vehicles).values({ userId: customer.id, year: 2025, make: "Synthetic", model: "Test" }).returning();
  const [slot] = await db.insert(timeSlots).values({ date: "2099-01-01", startTime: "10:00", endTime: "12:00", isPublished: true, isAvailable: true, maxBookings: 20 }).returning();
  const catalog = await db.select().from(services); const essential = catalog.find(s => s.category === "basic")!;
  const fresh = async (credit = false) => {
    const q = await createNativeQuote(customer.id, randomUUID(), { serviceId: essential.id, vehicleId: vehicle.id, fulfillmentMode: "scheduled", timeSlotId: slot.id, date: slot.date, time: slot.startTime, serviceLocation: "123 Fixture Way, Gilbert, AZ 85296", serviceLocationType: "other", applyReferralCredits: credit });
    return createBookingFromQuote(customer.id, q.id, randomUUID());
  };
  const b = await fresh(true);
  assert.equal(b.referralCreditAppliedCents, 500);
  assert.equal((await storage.getUser(customer.id))!.referralCreditBalanceCents, 0);
  await assert.rejects(cancelBooking(b.id, { customerId: other.id }), e => (e as any).status === 403);
  const cancels = await Promise.all([cancelBooking(b.id, { customerId: customer.id }), cancelBooking(b.id, { customerId: customer.id })]);
  assert.equal(cancels.filter(x => x.newlyCancelled).length, 1);
  assert.equal((await storage.getUser(customer.id))!.referralCreditBalanceCents, 500);
  assert.equal((await storage.getTimeSlotById(slot.id))!.currentBookings, 0);
  for (const action of [
    () => attachNativePaymentIntent(b.id, randomUUID(), "pi_synthetic"),
    () => markNativeBookingPaid(b.id, "pi_synthetic"),
    () => confirmZeroAmountBooking(b.id),
    () => redeemFreeWashCreditBooking(b.id, customer.id),
    () => storage.updateBookingPaymentInfo(b.id, { stripeSessionId: "pi_synthetic" }),
  ]) await assert.rejects(action(), e => (e as any).code === "BOOKING_CANCELLED");
  assert.equal((await storage.getUser(customer.id))!.freeWashCredits, 1);
  assert.equal((await db.select().from(notificationEvents)).length, 0);
  // ASAP has no slot-release marker: cancellation itself must prevent a late
  // success/zero-credit path from resurrecting it.
  const asapSelection = { serviceId: essential.id, vehicleId: vehicle.id, fulfillmentMode: "asap",
    serviceLocationType: "other", applyReferralCredits: false };
  await assert.rejects(createNativeQuote(customer.id, randomUUID(), {
    ...asapSelection, serviceLocation: "123 Fixture Way, Chandler, AZ 85225",
  }), { code: "OUTSIDE_SERVICE_AREA" });
  const asapQuote = await createNativeQuote(customer.id, randomUUID(), {
    ...asapSelection, serviceLocation: "123 Fixture Way, Gilbert, AZ 85296",
  });
  const asap = await createBookingFromQuote(customer.id, asapQuote.id, randomUUID());
  const cancelledAsap = await cancelBooking(asap.id, { customerId: customer.id });
  assert.equal(cancelledAsap.booking.slotReservationReleasedAt, null);
  await assert.rejects(markNativeBookingPaid(asap.id, "pi_synthetic_late"), e => (e as any).code === "BOOKING_CANCELLED");
  await assert.rejects(confirmZeroAmountBooking(asap.id), e => (e as any).code === "BOOKING_CANCELLED");
  const existing = await fresh(); await attachNativePaymentIntent(existing.id, randomUUID(), "pi_fixture_existing");
  const snapshot = await storage.getBookingById(existing.id);
  await assert.rejects(cancelBooking(existing.id, { customerId: customer.id }), e => (e as any).code === "PAYMENT_RECONCILIATION_REQUIRED");
  assert.deepEqual(await storage.getBookingById(existing.id), snapshot);
  const race = await fresh();
  const outcomes = await Promise.allSettled([cancelBooking(race.id, { customerId: customer.id }), attachNativePaymentIntent(race.id, randomUUID(), "pi_fixture_race")]);
  const afterRace = (await storage.getBookingById(race.id))!;
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert(afterRace.status === "cancelled" ? afterRace.stripeSessionId === null : afterRace.stripeSessionId === "pi_fixture_race");

  // Exercise actual Express routes without cookies. Verification is a local
  // synthetic double; live Clerk JWT signatures are checked separately in staging.
  const verifyToken = async (token: string) => {
    if (!["customer", "other", "provider", "rival"].includes(token)) throw new Error("Synthetic invalid token");
    return { sub: `compat_${token}` };
  };
  const app = express(); app.use(express.json()); server = registerRoutes(app, { verifyToken });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert(address && typeof address === "object"); const origin = `http://127.0.0.1:${address.port}`;
  async function request(method: string, path: string, who?: string, body?: unknown) {
    return fetch(origin + path, { method, headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  assert.equal((await request("GET", "/api/provider/available-jobs")).status, 401);
  assert.equal((await request("GET", "/api/provider/available-jobs", "invalid")).status, 401);
  assert.equal((await request("GET", "/api/provider/available-jobs", "customer")).status, 401);
  assert.equal((await request("GET", "/api/provider/available-jobs", "provider")).status, 200);
  const routeCancellation = await fresh();
  assert.equal((await request("PATCH", `/api/bookings/${routeCancellation.id}/cancel`, "other", {})).status, 403);
  for (let i = 0; i < 2; i++) {
    const r = await request("PATCH", `/api/bookings/${routeCancellation.id}/cancel`, "customer", {});
    assert.equal(r.status, 200); assert.equal((await r.json()).status, "cancelled");
  }
  const live = await fresh();
  const carPath = "/api/vehicles/" + vehicle.id;
  assert.equal((await request("DELETE", carPath, "other")).status, 403);
  assert.equal((await request("DELETE", carPath, "customer")).status, 409);
  assert.equal((await request("PATCH", carPath, "customer", {color:"Red"})).status, 409);
  const createLocation = await request("POST", "/api/addresses", "customer", {
    address: "45 Fixture Rd, Unit 9, Gilbert, AZ 85296", label: "work", isDefault: true, latitude: 33.32, longitude: -111.75,
  });
  assert.equal(createLocation.status, 201);
  const location = await createLocation.json();
  assert.equal(location.latitude, 33.32);
  assert.equal((await request("DELETE", "/api/addresses/" + location.id, "other")).status, 404);
  assert.equal((await request("DELETE", "/api/addresses/" + location.id, "customer")).status, 204);
  assert.equal((await request("POST", `/api/provider/accept-job/${live.id}`, "provider", {})).status, 400);
  await db.update(bookings).set({ isPaid: true, status: "confirmed", paymentStatus: "paid" }).where(eq(bookings.id, live.id));
  const offers = await (await request("GET", "/api/provider/available-jobs", "provider")).json();
  const offer = offers.find((item: {id: number}) => item.id === live.id);
  assert.equal(offer.city, "Gilbert");
  assert.equal(offer.serviceLocation, undefined);
  assert.equal(offer.distanceMiles, null);
  assert.equal((await request("POST", `/api/provider/accept-job/${live.id}`, "provider", {})).status, 200);
  const trip = `/api/provider/location/booking/${live.id}`;
  const tracking = `/api/tracking/${live.id}`;
  const fix = { latitude: 33.35, longitude: -111.75, accuracy: 12, capturedAt: new Date().toISOString() };
  assert.equal((await request("POST", trip, "provider", fix)).status, 409);
  assert.equal((await request("GET", tracking, "other")).status, 403);
  assert.equal((await request("GET", tracking, "rival")).status, 403);
  assert.equal((await request("POST", `/api/bookings/${live.id}/start`, "provider", {})).status, 409);
  assert.equal((await request("POST", `/api/bookings/${live.id}/status`, "customer", { status: "on_the_way" })).status, 403);
  for (const [path, body] of [["status", { status: "on_the_way" }], ["arrive", { baseDurationMinutes: 30 }], ["start", {}], ["complete", {}]] as const) {
    const r = await request("POST", `/api/bookings/${live.id}/${path}`, "provider", body); assert.equal(r.status, 200, path);
    if (path === "status") {
      assert.equal((await request("POST", trip, "rival", fix)).status, 403);
      assert.equal((await request("POST", trip, "provider", { ...fix, capturedAt: "2020-01-01T00:00:00Z" })).status, 400);
      // This street has no pin. Even healthy GPS must not fabricate a route.
      const freshFix = { ...fix, capturedAt: new Date().toISOString() };
      assert.equal((await request("POST", trip, "provider", freshFix)).status, 200);
      assert.equal((await request("POST", trip, "provider", freshFix)).status, 409);
      const response = await request("GET", tracking, "customer");
      assert.equal(response.headers.get("cache-control"), "no-store");
      const signal = await response.json();
      assert.equal(signal.providerId, provider.id);
      assert.equal(signal.bookingId, live.id);
      assert.equal(signal.providerLocation.lat, 33.35);
      assert.equal(signal.eta, null);
    } else {
      assert.equal((await request("GET", tracking, "customer")).status, 200);
      assert.equal(await (await request("GET", tracking, "customer")).json(), null);
      assert.equal((await request("POST", trip, "provider", fix)).status, 409);
      assert.equal((await storage.getBookingById(live.id))!.providerLatitude, null);
    }
  }
  const finished = (await storage.getBookingById(live.id))!; assert.equal(finished.providerEarnings, 2535);
  const retried = await request("POST", `/api/bookings/${live.id}/complete`, "provider", {}); assert.equal(retried.status, 200); assert.equal((await retried.json()).endTime, finished.endTime);
  assert.equal((await request("GET", "/api/services", "provider")).status, 200);
  const beforeReviews = (await storage.getUser(provider.id))!.ratingCount ?? 0;
  await assert.rejects(rateGarageVisit(other.id, live.id, { rating: 2 }), { status: 404 });
  const reviews = await Promise.all([4, 5].map(rating => rateGarageVisit(customer.id, live.id, { rating })));
  assert.equal(reviews.filter(r => r.created).length, 1);
  assert.equal(reviews[0].row.rating, reviews[1].row.rating);
  assert.equal((await storage.getUser(provider.id))!.ratingCount, beforeReviews + 1);
  assert.equal((await storage.getBookingById(live.id))!.tipAmount, null);
  const contended = await fresh();
  await db.update(bookings).set({ isPaid: true, status: "confirmed", paymentStatus: "paid" }).where(eq(bookings.id, contended.id));
  const claim = `/api/provider/accept-job/${contended.id}`;
  const claims = await Promise.all(["provider", "rival"].map(who => request("POST", claim, who, {})));
  assert.equal(claims.filter(response => response.status === 200).length, 1);
  assert.equal(claims.filter(response => [400, 409].includes(response.status)).length, 1);
  const claimed = (await storage.getBookingById(contended.id))!;
  assert.equal(claimed.providerId, claims[0].ok ? provider.id : rival.id);
  assert.equal(claimed.status, "assigned");
  assert.ok(claimed.acceptedAt);
  console.log("PASS: private tracking, location expiry, arrival cleanup and competing provider claims");
  console.log("PASS: unpaid cancellation/ownership/idempotency/credits/capacity; payment attachment race and no resurrection; actual provider bearer-only job, acceptance and lifecycle routes; canonical earnings and retry protection");
} finally {
  if (server) { server.emit("dapr:shutdown"); server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
  await pool.end();
}
