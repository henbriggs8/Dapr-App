import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { bookings, providerApplications, providerApplicationSetup, savedAddresses, services, timeSlots, users, vehicles } from "@shared/schema";
import { db, pool } from "./db";
import { createBookingFromQuote, createNativeQuote, reviewNativePayment } from "./native-payment-contract";
import { getRebookingOptions, getScheduledAvailability, rebookWindows } from "./rebooking";
import { storage } from "./storage";
import { requireLocalIntegrationDatabase } from "./test/isolated-integration";

requireLocalIntegrationDatabase();
const now = new Date().toISOString();

try {
  await storage.initialize();
  const [wash] = await db.select().from(services).where(eq(services.category, "basic"));
  const [detail] = await db.select().from(services).where(eq(services.category, "standard"));

  async function customer(username: string) {
    const [user] = await db.insert(users).values({ username, password: "local-only" }).returning();
    const [car] = await db.insert(vehicles).values({ userId: user.id, make: "Test", model: "Car", year: 2025 }).returning();
    const [address] = await db.insert(savedAddresses).values({
      userId: user.id, label: "home", address: "1 Test St, Gilbert, AZ 85234",
    }).returning();
    const [source] = await db.insert(bookings).values({
      userId: user.id, vehicleId: car.id, serviceId: wash.id, status: "completed", paymentStatus: "completed",
      isPaid: true, priceTier: "basic", timestamp: now, serviceLocation: address.address, serviceLocationType: "home",
    }).returning();
    return { user, car, address, source };
  }
  const a = await customer("window_owner_a");
  const b = await customer("window_owner_b");
  async function provider(username: string, weekends: boolean) {
    const [user] = await db.insert(users).values({ username, password: "local-only", isProvider: true }).returning();
    const [application] = await db.insert(providerApplications).values({
      userId: user.id, applicationStatus: "active_provider", availableWeekdays: true, availableWeekends: weekends,
      createdAt: now, updatedAt: now,
    }).returning();
    await db.insert(providerApplicationSetup).values({
      userId: user.id, applicationId: application.id, serviceAreaRegion: "Gilbert", serviceAreaZipCodes: ["85234"],
      maxTravelRadius: 15, serviceAreaConfirmedAt: now, createdAt: now, updatedAt: now,
    });
    return { user, application };
  }
  const { user: pro, application } = await provider("window_pro", false);

  async function window(date: string, startTime: string, endTime: string, maxBookings = 2) {
    const [slot] = await db.insert(timeSlots).values({ date, startTime, endTime, maxBookings, isAvailable: true, isPublished: true }).returning();
    return slot;
  }
  const morning = await window("2099-01-06", "09:00", "09:30");
  const occupied = await window("2099-01-06", "10:00", "10:30");
  const extension = await window("2099-01-06", "11:15", "11:45");
  const boundary = await window("2099-01-06", "11:30", "12:00");
  const weekend = await window("2099-01-10", "08:00", "08:30");
  const select = (serviceId = wash.id, addOnIds: string[] = []) =>
    getRebookingOptions(a.user.id, { sourceBookingId: a.source.id, addressId: a.address.id, vehicleId: a.car.id, serviceId, addOnIds });
  const ids = async (serviceId = wash.id, extras: string[] = []) => (await select(serviceId, extras)).slots.map(s => s.id);

  const garage = async (date: string, serviceId = wash.id, addOnIds: string[] = []) =>
    (await getScheduledAvailability(a.user.id, { addressId: a.address.id, vehicleId: a.car.id, serviceId, date, addOnIds })).map(s => s.id);
  assert.deepEqual(await garage(weekend.date), []);
  assert.deepEqual(await garage(morning.date), [morning.id, occupied.id, extension.id, boundary.id]);
  assert.equal((await ids())[0], morning.id);
  assert(!(await ids()).includes(weekend.id), "provider weekday coverage");
  await db.update(users).set({ currentStatus: "inactive" }).where(eq(users.id, pro.id));
  assert.deepEqual(await ids(), []);
  assert.deepEqual(await garage(morning.date), []);
  await db.update(users).set({ currentStatus: "offline" }).where(eq(users.id, pro.id));
  assert.deepEqual(await rebookWindows(db, "85297", 30, a.car.id), []);
  const [work] = await db.insert(bookings).values({
    userId: b.user.id, vehicleId: b.car.id, providerId: pro.id, serviceId: wash.id, timeSlotId: occupied.id,
    priceTier: "basic", status: "in_progress", isPaid: true, timestamp: now, serviceLocation: b.address.address,
    serviceLocationType: "home", addOns: [{ id: "clay-bar", durationMinutes: 45 }],
    estimatedCompletionTime: "2099-01-06T18:30:00Z",
  }).returning();
  assert.deepEqual(await garage(morning.date), [morning.id, boundary.id]);
  assert.deepEqual(await garage(morning.date, detail.id), [boundary.id]);
  assert.deepEqual(await garage(morning.date, wash.id, ["clay-bar"]), [boundary.id]);
  assert((await ids()).includes(morning.id), "a 30-minute service fits before occupied work");
  assert(!(await ids(detail.id)).includes(morning.id), "a 90-minute service overlaps occupied work");
  assert(!(await ids(wash.id, ["clay-bar"])).includes(morning.id), "requested add-on duration counts");
  assert(!(await ids()).includes(extension.id), "the later provider estimate extends the occupied period");
  assert((await ids()).includes(boundary.id), "an exact end/start boundary is available");
  await db.update(bookings).set({ estimatedCompletionTime: "2099-01-06T17:15:00Z" }).where(eq(bookings.id, work.id));
  const overlap = await window("2099-01-06", "11:00", "11:30");
  assert(!(await ids()).includes(overlap.id), "an earlier estimate cannot shorten service plus add-ons");

  const { rows: clock } = await pool.query<{ date: string; start: string; end: string }>(
    "select to_char(t,'YYYY-MM-DD') as date,to_char(t,'HH24:MI') as start,to_char(t+interval '10 minutes','HH24:MI') as end " +
    "from (select (now() at time zone 'America/Phoenix') + hours * interval '1 hour' as t from (values (-2),(2)) as h(hours)) as times order by t");
  const past = await window(clock[0].date, clock[0].start, clock[0].end);
  const future = await window(clock[1].date, clock[1].start, clock[1].end);
  await db.update(providerApplications).set({ availableWeekends: true }).where(eq(providerApplications.id, application.id));
  await db.transaction(async tx => {
    await tx.execute(sql`set local time zone 'Asia/Tokyo'`);
    const windows = await rebookWindows(tx, "85234", 30, a.car.id);
    assert(!windows.some(s => s.id === past.id));
    assert.equal(windows[0].id, future.id, "Phoenix earliest appointment is independent of the database session zone");
    assert.deepEqual((await rebookWindows(tx, "85234", 30, a.car.id, future.id)).map(s => s.id), [future.id]);
  });
  await db.update(timeSlots).set({ currentBookings: future.maxBookings }).where(eq(timeSlots.id, future.id));
  assert(!(await ids()).includes(future.id), "a full published slot is excluded");

  type Checkout = "home" | "history" | "standard" | "legacy" | "garage";
  async function prepare(owner: typeof a, slot: typeof morning, checkout: Checkout, service = wash) {
    if (checkout === "legacy") {
      return () => storage.createBooking({
        userId: owner.user.id, vehicleId: owner.car.id, serviceId: service.id, timeSlotId: slot.id,
        date: slot.date, time: slot.startTime, serviceLocation: owner.address.address, serviceLocationType: "home",
        priceTier: "basic", timestamp: now, status: "pending", paymentStatus: "pending", isPaid: false,
        serviceDuration: service.duration,
      }, { id: slot.id, date: slot.date, duration: service.duration });
    }
    const context = checkout === "standard" || checkout === "garage" ? undefined :
      { sourceBookingId: owner.source.id, addressId: owner.address.id, source: checkout };
    const quote = await createNativeQuote(owner.user.id, randomUUID(), {
      serviceId: service.id, vehicleId: owner.car.id, fulfillmentMode: "scheduled", timeSlotId: slot.id,
      date: slot.date, time: slot.startTime, serviceLocation: owner.address.address, serviceLocationType: "home",
      savedAddressId: checkout === "garage" ? owner.address.id : undefined, applyReferralCredits: false,
    }, context);
    return () => createBookingFromQuote(owner.user.id, quote.id, randomUUID());
  }

  async function compete(first: typeof morning, second: typeof morning, other: Checkout = "history",
                         service = wash, firstChannel: Checkout = "home") {
    const [one, two] = await Promise.all([prepare(a, first, firstChannel, service), prepare(b, second, other)]);
    // Hold the inventory lock until PostgreSQL can see both reservations queued on it.
    const gate = await pool.connect();
    let attempts: Promise<PromiseSettledResult<Awaited<ReturnType<typeof createBookingFromQuote>>>[]>;
    try {
      await gate.query("begin");
      await gate.query("select pg_advisory_xact_lock(61427, 1)");
      attempts = Promise.allSettled([one(), two()]);
      let queued = 0;
      const deadline = Date.now() + 10000;
      while (queued < 2 && Date.now() < deadline) {
        const waiters = await gate.query("select count(distinct pid)::int as n from pg_locks where locktype='advisory' and classid=61427 and objid=1 and not granted");
        queued = waiters.rows[0].n;
        if (queued < 2) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(queued, 2, "both customers reached the reservation lock on separate database sessions");
    } finally {
      await gate.query("rollback");
      gate.release();
    }
    const outcomes = await attempts;
    assert.equal(outcomes.filter(o => o.status === "fulfilled").length, 1);
    const rejected = outcomes.find(o => o.status === "rejected");
    assert.equal(rejected?.reason.code, "TIME_SLOT_UNAVAILABLE");
    const distinct = [...new Set([first.id, second.id])];
    const held = await Promise.all(distinct.map(id => storage.getTimeSlotById(id)));
    assert.equal(held.reduce((n, slot) => n + (slot?.currentBookings ?? 0), 0), 1);
  }
  const shared = await window("2099-01-12", "08:00", "08:30", 1);
  await compete(shared, shared);
  const left = await window("2099-01-13", "09:00", "09:30");
  const right = await window("2099-01-13", "09:15", "09:45");
  await compete(left, right);
  const scarce = await window("2099-01-14", "09:00", "09:30", 1);
  await compete(scarce, scarce, "garage", wash, "garage");
  await compete(await window("2099-01-15", "09:00", "09:30"),
                await window("2099-01-15", "09:30", "10:00"), "garage", detail);
  // A 90-minute repeat and a regular wash in the next published slot need the same pro.
  for (const [index, channel] of (["standard", "legacy"] as const).entries()) {
    const day = (offset: number) => `2099-02-${String(1 + index * 4 + offset).padStart(2, "0")}`;
    await compete(await window(day(0), "09:00", "09:30"), await window(day(0), "09:30", "10:00"), channel, detail);
    for (const [offset, repeatFirst] of [[1, true], [2, false]] as const) {
      const early = await window(day(offset), "09:00", "09:30");
      const late = await window(day(offset), "09:30", "10:00");
      const repeat = await prepare(a, early, "history", detail);
      const regular = await prepare(b, late, channel);
      const [first, second] = repeatFirst ? [repeat, regular] : [regular, repeat];
      await first();
      await assert.rejects(second(), { code: "TIME_SLOT_UNAVAILABLE" });
      const rows = await Promise.all([storage.getTimeSlotById(early.id), storage.getTimeSlotById(late.id)]);
      assert.equal(rows.reduce((n, slot) => n + slot!.currentBookings, 0), 1);
    }
  }
  const firstGarage = await window("2099-02-09", "08:00", "08:30");
  const nextGarage = await window("2099-02-09", "09:00", "09:30");
  const reserveGarage = await prepare(a, firstGarage, "garage", detail);
  const otherGarage = await prepare(b, nextGarage, "garage");
  const otherClassic = await prepare(b, nextGarage, "standard");
  await reserveGarage();
  await assert.rejects(otherGarage(), {code: "TIME_SLOT_UNAVAILABLE"});
  await assert.rejects(otherClassic(), {code: "TIME_SLOT_UNAVAILABLE"});
  await provider("window_pro_2", true);
  assert.deepEqual(await garage(nextGarage.date), [], "same vehicle cannot use overlapping supply even with a second pro");
  await otherGarage();
  const early = await window("2099-02-10", "09:00", "09:30");
  const late = await window("2099-02-10", "09:30", "10:00");
  const repeat = await prepare(a, early, "home", detail);
  const regular = await prepare(b, late, "standard");
  await repeat();
  await regular();
  assert.equal((await storage.getTimeSlotById(late.id))?.currentBookings, 1);
  // Cross-device checkout and abandonment serialize independently of Stripe.
  const holdSlot = await window("2099-02-12", "09:00", "09:30", 1);
  const [reserve, otherDevice] = await Promise.all([prepare(a, holdSlot, "garage"), prepare(a, holdSlot, "garage")]);
  const [held, replay] = await Promise.all([reserve(), reserve()]);
  assert.equal(held.id, replay.id);
  await assert.rejects(otherDevice(), {code: "CHECKOUT_PENDING"});
  await assert.rejects(reviewNativePayment(b.user.id, held.id, true), {code: "BOOKING_NOT_FOUND"});
  assert.equal((await storage.getTimeSlotById(holdSlot.id))?.currentBookings, 1);
  const releases = await Promise.all([reviewNativePayment(a.user.id, held.id, true), reviewNativePayment(a.user.id, held.id, true)]);
  assert.ok(releases.every(result => result.status.reconciliationStatus === "closed"));
  assert.equal((await storage.getTimeSlotById(holdSlot.id))?.currentBookings, 0);
  const takeSlot = await prepare(b, holdSlot, "garage");
  await takeSlot();
  await reviewNativePayment(a.user.id, held.id, true);
  assert.equal((await storage.getTimeSlotById(holdSlot.id))?.currentBookings, 1);
  // A failed legacy booking insert must roll back the preceding slot increment.
  const key = randomUUID();
  await db.update(bookings).set({ bookingIdempotencyKey: key }).where(eq(bookings.id, a.source.id));
  const retrySlot = await window("2099-02-11", "09:00", "09:30", 1);
  await assert.rejects(storage.createBooking({
    userId: a.user.id, vehicleId: a.car.id, serviceId: wash.id, timeSlotId: retrySlot.id, date: retrySlot.date,
    time: retrySlot.startTime, serviceLocation: a.address.address, serviceLocationType: "home",
    priceTier: "basic", timestamp: now, bookingIdempotencyKey: key,
  }, { id: retrySlot.id, date: retrySlot.date, duration: wash.duration }),
  (error: Error & { cause?: { code?: string } }) => error.cause?.code === "23505");
  assert.equal((await storage.getTimeSlotById(retrySlot.id))?.currentBookings, 0);
  console.log("PASS mixed native, legacy and repeat reservations in both orders, simultaneous contenders and two-provider supply");
  console.log("PASS earliest and selected windows, Phoenix time, coverage, capacity, durations and two-customer reservation races");
} finally {
  await pool.end();
}
