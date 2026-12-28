import assert from "node:assert/strict";
import test from "node:test";
import { insertVehicleSchema } from "@shared/schema";
import { checkCarIsIdle, readAddress, createCar, editCar, requireMatchingAddress } from "./garage-records";
import { MemStorage } from "./storage";
import { requireServiceAddress } from "./customer-service-area";
import { nativeQuoteRequestSchema, serializeQuote } from "./native-payment-contract";

test("Garage paint and vehicle identity round-trip through the vehicle schema, scoped to the customer", async () => {
  const storage = new MemStorage();
  const car = await storage.createVehicle(insertVehicleSchema.parse({
    year: 2022, make: "Honda", model: "Accord", color: "Light forest green", userId: 17,
  }));
  const [saved] = await storage.getUserVehicles(17);
  assert.equal(saved.id, car.id);
  assert.equal(saved.color, "Light forest green");
  assert.equal(saved.model, "Accord");
  assert.deepEqual(await storage.getUserVehicles(18), []);
});

test("Garage sends the same eligible address on ASAP and scheduled quotes", () => {
  const common = { serviceId: 2, vehicleId: 3, serviceLocation: "42 Test Rd, Apt 4, Gilbert, AZ 85296", serviceLocationType: "home" };
  for (const timing of [{ fulfillmentMode: "asap" }, { fulfillmentMode: "scheduled", date: "2099-01-01", time: "10:00", timeSlotId: 7 }]) {
    const request = nativeQuoteRequestSchema.parse({ ...common, ...timing });
    assert.equal(requireServiceAddress(request.serviceLocation), "85296");
    assert.equal(request.vehicleId, common.vehicleId);
    assert.throws(() => requireServiceAddress("42 Test Rd, Chandler, AZ 85225"), { code: "OUTSIDE_SERVICE_AREA" });
  }
});

test("first checkout sends duration and only an isolated test publishable key, never private Stripe data", () => {
  // This test runs in its own process under scripts/test-unit.mjs with network access disabled.
  const keys = ["APP_ENV", "STRIPE_SECRET_KEY", "VITE_STRIPE_PUBLISHABLE_KEY"];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    process.env.APP_ENV = "staging";
    process.env.STRIPE_SECRET_KEY = "sk_test_garage_fixture";
    process.env.VITE_STRIPE_PUBLISHABLE_KEY = "pk_test_garage_fixture";
    const input = {
      id: "quote-test", serviceId: 1, vehicleId: 2, fulfillmentMode: "asap",
      scheduledDurationMinutes: 30, totalAmountCents: 3900,
    } as Parameters<typeof serializeQuote>[0];
    const quote = serializeQuote(input);
    assert.equal(quote.quoteId, input.id);
    assert.equal(quote.supportsPaymentRecovery, true);
    assert.equal(quote.estimatedDurationMinutes, 30);
    assert.equal(quote.totalAmountCents, 3900);
    assert.equal(quote.stagingPublishableKey, "pk_test_garage_fixture");
    assert.ok(!JSON.stringify(quote).includes("sk_test_"));
    process.env.APP_ENV = "test";
    assert.equal(serializeQuote(input).stagingPublishableKey, null);
  } finally {
    for (const [name, prior] of saved) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  }
});

test("Garage protects pending payment, scheduled, active and unfamiliar visits", () => {
  for (const status of ["pending", "awaiting_payment", "payment_pending", "scheduled", "confirmed", "on the way", "arrived", "in_progress", "new_stage"]) {
    assert.throws(() => checkCarIsIdle([{status, paymentStatus: null}]), {code:"VEHICLE_IN_USE"});
  }
  for (const status of ["finished", "completed", "payment_expired", "cancelled", "refunded"]) {
    assert.doesNotThrow(() => checkCarIsIdle([{status, paymentStatus: "completed"}]));
  }
});

test("Garage edits keep identity, private notes and plate. Deleting a vehicle leaves the original receipt intact", async () => {
  const storage = new MemStorage();
  const saved = await storage.createVehicle({ ...createCar.parse({
    year: 2025, make: "Kia", model: "Telluride", color: "Blue", notes: "test note", licensePlate: "TEST",
    bodyStyle: "midsize", userId: 99,
  }), userId: 17 });
  const visit = await storage.createBooking({
    userId: 17, vehicleId: saved.id, serviceId: 1, status: "completed", priceTier: "basic",
    serviceLocation: "42 Test Rd, Gilbert, AZ 85296", serviceLocationType: "home", timestamp: new Date().toISOString(),
  });
  await assert.rejects(storage.updateVehicle(saved.id, {color: "Yellow"}, 18), {code: "VEHICLE_NOT_FOUND"});
  await assert.rejects(storage.deleteVehicle(saved.id, 18), {code: "VEHICLE_NOT_FOUND"});
  const changed = await storage.updateVehicle(saved.id, editCar.parse({userId: 99, color:"Silver"}), 17);
  assert.equal(changed.userId, 17);
  assert.equal(changed.color, "Silver");
  assert.equal(changed.notes, "test note");
  assert.equal(changed.licensePlate, "TEST");
  assert.equal(changed.bodyStyle, "midsize");
  await storage.deleteVehicle(saved.id, 17);
  assert.deepEqual(await storage.getUserVehicles(17), []);
  assert.equal((await storage.getBookingById(visit.id))?.vehicleSummary, "2025 Kia Telluride Blue");
  assert.throws(() => editCar.parse({year: 1200}));
  assert.throws(() => editCar.parse({bodyStyle: "invalid"}));
});

test("Home, work, unit numbers and custom labels survive a default change without sharing addresses", async () => {
  const storage = new MemStorage();
  const street = "42 Test Rd, Unit 9, Gilbert, AZ 85296";
  const home = await storage.createSavedAddress({userId: 17, ...readAddress({
    label: "Home", address: street, latitude: 33.30, longitude: -111.77,
  })});
  assert.equal(home.isDefault, true);
  assert.equal(readAddress({label:"Work"}, home).label, "work");
  assert.equal(readAddress({label:"Work"}, home).latitude, home.latitude);
  assert.equal(readAddress({address:"45 Test Rd, Gilbert, AZ 85296"}, home).latitude, null);
  const next = await storage.createSavedAddress({userId: 17, ...readAddress({
    label: "Mom’s House", address:"43 Test Rd, Gilbert, AZ 85296", isDefault:true,
  })});
  assert.equal(next.label, "Mom’s House");
  assert.equal((await storage.getSavedAddresses(17)).filter(a => a.isDefault)[0].id, next.id);
  assert.equal(await storage.deleteSavedAddress(next.id, 18), false);
  await storage.deleteSavedAddress(next.id, 17);
  assert.deepEqual(await storage.getSavedAddresses(17), [home]);
  assert.throws(() => requireMatchingAddress(home, 18, street), { code: "ADDRESS_CHANGED" });
  assert.throws(() => requireMatchingAddress(home, 17, "other"), { code: "ADDRESS_CHANGED" });
  assert.throws(() => readAddress({label:"Work",address:"42 Test Rd, Chandler, AZ 85225"}), {code: "OUTSIDE_SERVICE_AREA"});
  for (const point of [{latitude: 32}, {latitude:99,longitude:12}, {latitude:0, longitude:0}]) {
    assert.throws(() => readAddress({address:street, label:"Home", ...point}));
  }
});
