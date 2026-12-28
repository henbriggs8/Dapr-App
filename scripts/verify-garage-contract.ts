// Run via the customer regression script with synthetic Swift inputs and a network guard.
// Rows, payment transitions and route geometry are fixtures. No HTTP server, database or SDK calls.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { Booking, SavedAddress } from "@shared/schema";
import { garageCapabilities } from "../server/garage-release";
import { customerMarkets } from "../server/customer-service-area";
import { requireCompleted, reviewInput, tipCommand } from "../server/garage-aftercare";
import { checkCarIsIdle, createCar, readAddress, requireMatchingAddress, vehicleSummary } from "../server/garage-records";
import { routeOffer, type dispatchProvider } from "../server/garage-routing";
import { customerVisit, forgetRoute, point, readTripLocation, retainRoute, trackingSnapshot } from "../server/live-tracking";
import { nativeQuoteRequestSchema, paymentReview, serializeQuote } from "../server/native-payment-contract";
import { eligibleRebookSource, garageScheduleSchema, rebookingOptionsSchema } from "../server/rebooking";

assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.STRIPE_SECRET_KEY, "sk_test_offline");
process.env.APP_ENV = "staging";
const [customerFile, locationFile, outputFile] = process.argv.slice(2);
const input = JSON.parse(readFileSync(customerFile, "utf8"));
const now = new Date(1_800_000_000_000);
const stamp = (seconds: number) => new Date(now.getTime() + seconds * 1000).toISOString();
const owner = 23;
const vehicle = { ...createCar.parse(input.vehicle), id: 1, userId: owner };
const address: SavedAddress = { ...readAddress(input.address), id: 1, userId: owner };
const slot = garageScheduleSchema.parse(input.schedule);
const requests = (input.requests as unknown[]).map(row => nativeQuoteRequestSchema.parse(row));
const [asap, scheduled] = requests;
assert.equal(asap.fulfillmentMode, "asap");
assert.equal(scheduled.fulfillmentMode, "scheduled");
assert.equal(slot.date, scheduled.date);
assert.equal(slot.addressId, address.id);
assert.equal(slot.vehicleId, vehicle.id);
assert.equal(slot.serviceId, scheduled.serviceId);
const quotes = requests.map((q, i) => {
  requireMatchingAddress(address, owner, q.serviceLocation);
  assert.equal(q.savedAddressId, address.id);
  assert.equal(q.vehicleId, vehicle.id);
  assert.equal(q.serviceLatitude, address.latitude);
  assert.equal(q.serviceLongitude, address.longitude);
  return serializeQuote({
    ...q, id: `fixture-${i}`, addOns: [], subtotalCents: 3900, totalAmountCents: 3900,
    userId: owner, savedAddressId: address.id, timeSlotId: q.timeSlotId ?? null,
    vehicleSummary: vehicleSummary({ ...vehicle, color: vehicle.color ?? null }),
    serviceLatitude: address.latitude, serviceLongitude: address.longitude,
    date: q.date ?? "2027-01-15", time: q.time ?? "01:00", priceTier: "basic",
    idempotencyKey: `key-${i}`, requestFingerprint: `request-${i}`,
    referralDiscountCents: 0, referralCreditAppliedCents: 0, createdAt: stamp(0), expiresAt: stamp(600),
    scheduledDurationMinutes: 30, consumedAt: null, bookingId: null, rebooking: null,
    promoCode: null, promoDiscountCents: 0, promoDiscountLabel: null, discountMessage: null,
  });
});

const pro: Awaited<ReturnType<typeof dispatchProvider>> = {
  id: 11, isProvider: true, applicationStatus: "active_provider", currentStatus: "online",
  lastHeartbeatAt: now, lastLocationUpdate: stamp(-5), latitude: 33.35, longitude: -111.75,
  weekdays: true, weekends: true, confirmed: stamp(-60), zips: ["85296"], radius: 10,
};
const held = {
  ...asap, id: 81, userId: owner, quoteId: quotes[0].quoteId, amount: quotes[0].totalAmountCents,
  status: "awaiting_payment", isPaid: false, paymentStatus: "payment_pending", providerId: null,
  timestamp: stamp(0), priceTier: "basic", previousProviders: [], slotReservationReleasedAt: null,
} as unknown as Booking;
const matching = { ...held, isPaid: true, paymentStatus: "paid", status: "confirmed" };
const upcoming = { ...matching, ...scheduled, id: 82, quoteId: quotes[1].quoteId };
const cancelled = { ...upcoming, status: "cancelled", slotReservationReleasedAt: stamp(1) };
assert.equal(routeOffer(held, pro, now), null);
assert.ok(routeOffer(matching, pro, now));
assert.ok(routeOffer(upcoming, pro, now));
assert.equal(routeOffer(cancelled, pro, now), null);
assert.throws(() => checkCarIsIdle([matching]));

const fix = readTripLocation(JSON.parse(readFileSync(locationFile, "utf8")), now.getTime());
assert.ok(fix);
const driving = {
  ...matching, providerId: pro.id, status: "on_the_way", trackingEnabled: true,
  arrivalTime: null, providerLatitude: fix.lat, providerLongitude: fix.lng, lastLocationUpdate: fix.at,
  estimatedArrival: stamp(480), distanceToCustomer: 2.3,
};
const route = [point(fix.lat, fix.lng)!, point(33.355, -111.75)!, point(address.latitude, address.longitude)!];
retainRoute(driving, { durationSeconds: 480, distanceMiles: 2.3, path: route });
const info = trackingSnapshot(driving, now.getTime());
forgetRoute(driving.id);
assert.equal(info?.etaSource, "driving");
const completed = { ...driving, status: "completed", trackingEnabled: false };
requireCompleted(completed, owner, false);
const rated = { ...completed, rating: reviewInput.parse(input.rating).rating };
requireCompleted(rated, owner);
const tip = tipCommand.parse(input.tip);
assert.equal(tip.action, "prepare");
const receipt = customerVisit({ ...rated, tipAmount: tip.cents });
checkCarIsIdle([receipt, cancelled]);
assert.ok(eligibleRebookSource(receipt));
assert.ok(!eligibleRebookSource(cancelled));
const repeat = rebookingOptionsSchema.parse(input.rebook);
assert.equal(repeat.sourceBookingId, receipt.id);
assert.equal(repeat.selectedSlotId, scheduled.timeSlotId);
assert.equal(repeat.vehicleId, vehicle.id);
assert.equal(repeat.addressId, address.id);
writeFileSync(outputFile, JSON.stringify({
  area: { markets: customerMarkets, ...garageCapabilities() },
  paused: { markets: customerMarkets, ...garageCapabilities({ APP_ENV: "staging", GARAGE_NEW_BOOKINGS_ENABLED: "false" }) },
  vehicle, address, quotes, matching, upcoming, cancelled,
  pending: paymentReview(held).status, paid: paymentReview(matching).status, closed: paymentReview(cancelled).status,
  driving, info, receipt,
}));
