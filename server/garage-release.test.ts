import assert from "node:assert/strict";
import test from "node:test";
import { db } from "./db";
import { garageCapabilities, requireGarageIntake } from "./garage-release";
import { createBookingFromQuote, createNativeQuote } from "./native-payment-contract";

const paused = { status: 409, code: "GARAGE_BOOKINGS_PAUSED" };
const staging = { APP_ENV: "staging" };

test("discovery keeps v4 during a pause and retains the prior v3 response for legacy servers", () => {
  assert.deepEqual(garageCapabilities({ APP_ENV: "test" }), { garageVersion: 3 });
  for (const value of [undefined, "true", "false", "invalid", ""]) {
    const config = garageCapabilities({ ...staging, GARAGE_NEW_BOOKINGS_ENABLED: value });
    assert.equal(config.garageVersion, 4);
    assert.equal(config.garageBookingsEnabled, value === undefined || value === "true");
  }
});

test("a pause stops new Garage quotes and reservations while committed attempts recover", async t => {
  // Exercise the real contract functions with read-only Drizzle doubles. No listener,
  // real database, payment intent, or notification is needed for the admission checks.
  const prior = [process.env.APP_ENV, process.env.GARAGE_NEW_BOOKINGS_ENABLED];
  process.env.APP_ENV = "staging";
  process.env.GARAGE_NEW_BOOKINGS_ENABLED = "false";
  t.after(() => {
    for (const [i, key] of ["APP_ENV", "GARAGE_NEW_BOOKINGS_ENABLED"].entries()) {
      if (prior[i] === undefined) delete process.env[key];
      else process.env[key] = prior[i];
    }
  });
  assert.doesNotThrow(() => requireGarageIntake(null, false));
  assert.throws(() => requireGarageIntake(undefined, true), paused);
  const reads: unknown[][] = [];
  const read = () => {
    assert.ok(reads.length, "Unexpected read after admission check");
    return reads.shift();
  };
  const query = { from: () => query, where: () => query, limit: read, orderBy: read };
  const tx = { select: () => query, execute: async () => {} };
  t.mock.method(db, "select", tx.select);
  t.mock.method(db, "transaction", (run: (connection: typeof tx) => unknown) => run(tx));
  const booking = { id: 42, userId: 7, quoteId: "q", status: "awaiting_payment" };
  const quote = { id: "q", userId: 7, savedAddressId: 3 };
  for (const timing of [{ fulfillmentMode: "asap" },
    { fulfillmentMode: "scheduled", timeSlotId: 5, date: "2027-01-15", time: "12:00" }]) {
    reads.push([{ id: 1, name: "Essential Wash", category: "basic" }], []);
    await assert.rejects(createNativeQuote(7, "a", {
      serviceId: 1, vehicleId: 2, savedAddressId: 3, serviceLocationType: "home",
      serviceLocation: "123 Example Road, Gilbert, AZ 85296", ...timing,
    }), paused);
    reads.push([], [{ ...quote, ...timing }]);
    await assert.rejects(createBookingFromQuote(7, "q", "b"), paused);
  }

  reads.push([booking]);
  assert.equal(await createBookingFromQuote(7, "q", "b"), booking);
  reads.push([], [{ ...quote, bookingId: 42 }], [booking]);
  assert.equal(await createBookingFromQuote(7, "q", "retry"), booking);
  reads.push([booking]);
  await assert.rejects(createBookingFromQuote(8, "q", "b"), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal(reads.length, 0);
  process.env.GARAGE_NEW_BOOKINGS_ENABLED = "true";
  assert.doesNotThrow(() => requireGarageIntake(3, false));
  assert.doesNotThrow(() => requireGarageIntake(3, true));
});
