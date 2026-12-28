import assert from "node:assert/strict";
import test from "node:test";
import type { Booking } from "@shared/schema";
import { canAlertForOffer, routeOffer, type dispatchProvider } from "./garage-routing";
import { customerVisit, drivingRoute, forgetRoute, point, readLocation, readTripLocation, retainRoute, trackingSnapshot } from "./live-tracking";

const now = new Date("2026-12-17T02:00:00.000Z");
const time = now.getTime();
const stamp = (seconds: number) => new Date(time + seconds * 1000).toISOString();
const pro: Awaited<ReturnType<typeof dispatchProvider>> = {
  id: 11, isProvider: true, currentStatus: "online", applicationStatus: "active_provider",
  lastHeartbeatAt: now, lastLocationUpdate: stamp(-5), latitude: 33.35, longitude: -111.75,
  weekdays: true, weekends: false, confirmed: stamp(-60), zips: ["85296"], radius: 10,
};
const job: Parameters<typeof routeOffer>[0] = {
  userId: 23, status: "confirmed", paymentStatus: "paid", isPaid: true, providerId: null,
  previousProviders: [], slotReservationReleasedAt: null, fulfillmentMode: "scheduled", date: "2026-12-17",
  serviceLocation: "1 Test St, Unit 9, Gilbert, AZ 85296", serviceLatitude: 33.36, serviceLongitude: -111.75,
};
const trip = {
  ...job, id: 81, status: "on_the_way", providerId: pro.id, trackingEnabled: true, arrivalTime: null,
  providerLatitude: pro.latitude, providerLongitude: pro.longitude, lastLocationUpdate: stamp(-5),
  estimatedArrival: stamp(475), distanceToCustomer: 2.3,
} as Booking;

test("only confirmed paid and unclaimed jobs reach eligible pros", () => {
  assert.deepEqual(routeOffer(job, pro, now), { distanceMiles: 0.7 });
  for (const patch of [
    { status: "awaiting_payment" }, { status: "cancelled" }, { isPaid: false }, { paymentStatus: "failed" },
    { paymentStatus: "succeeded" }, { paymentStatus: "refunded" }, { slotReservationReleasedAt: stamp(-10) }, { providerId: 9 },
    { userId: pro.id }, { previousProviders: [5, "11"] }, { serviceLocation: "Gilbert, AZ 85296" },
  ]) assert.equal(routeOffer({ ...job, ...patch }, pro, now), null, JSON.stringify(patch));
});

test("online, present, confirmed coverage and Arizona weekdays required at claim", () => {
  for (const patch of [
    { applicationStatus: "pending" }, { currentStatus: "offline" }, { currentStatus: "inactive" },
    { isProvider: false }, { confirmed: null }, { zips: ["85233"] }, { weekdays: false },
    { lastHeartbeatAt: null }, { lastHeartbeatAt: new Date(stamp(-990)) }, { lastHeartbeatAt: new Date(stamp(30)) },
  ]) assert.equal(routeOffer(job, { ...pro, ...patch }, now), null, JSON.stringify(patch));
  const weekend = { ...job, date: "2026-12-19" };
  assert.equal(routeOffer(weekend, pro, now), null);
  assert.ok(routeOffer(weekend, { ...pro, weekends: true }, now));
  const friday = new Date("2026-12-19T03:00:00Z"); // Friday evening in Arizona
  assert.ok(routeOffer({ ...weekend, fulfillmentMode: "asap" }, {
    ...pro, lastHeartbeatAt: friday, lastLocationUpdate: friday.toISOString(),
  }, friday));
});

test("a service pin enforces radius and freshness, an unpinned street has no invented distance", () => {
  for (const patch of [{ latitude: null }, { latitude: 34 }, { lastLocationUpdate: stamp(-900) },
    { longitude: NaN }, { latitude: 33.49, radius: 5 }, { latitude: 33.62, radius: 50 }]) {
    assert.equal(routeOffer(job, { ...pro, ...patch }, now), null);
  }
  assert.equal(routeOffer({ ...job, serviceLatitude: null }, pro, now), null);
  const address = { ...job, serviceLatitude: null, serviceLongitude: null };
  assert.deepEqual(routeOffer(address, { ...pro, latitude: null }, now), { distanceMiles: null });
  assert.equal(routeOffer(address, { ...pro, zips: [] }, now), null);
});

test("only timestamped mobile GPS fixes with accuracy can drive the customer map", () => {
  const legacy = { latitude: 33.35, longitude: -111.75 };
  assert.ok(readLocation(legacy, time));
  assert.equal(readTripLocation(legacy, time), null);
  assert.equal(readTripLocation({ ...legacy, capturedAt: stamp(0) }, time), null);
  assert.equal(readTripLocation({ ...legacy, accuracy: 9, capturedAt: stamp(0).slice(0, -1) }, time), null);
  assert.ok(readTripLocation({ ...legacy, accuracy: 9, capturedAt: stamp(0) }, time));
});

test("invalid, noisy, expired and future GPS samples are rejected", () => {
  const fix = { latitude: 33.35, longitude: -111.75, accuracy: 12, capturedAt: stamp(-2) };
  assert.deepEqual(readLocation(fix, time), { lat: 33.35, lng: -111.75, at: stamp(-2) });
  for (const patch of [
    { capturedAt: stamp(-90) }, { capturedAt: stamp(6) }, { capturedAt: "bad" }, { accuracy: -1 }, { accuracy: 101 },
    { latitude: "33" }, { latitude: 0, longitude: 0 }, { longitude: 181 }, { latitude: NaN },
  ]) assert.equal(readLocation({ ...fix, ...patch }, time), null);
});

const origin = point(33.35, -111.75)!;
const destination = point(33.36, -111.75)!;
const geometry = { coordinates: [[-111.75, 33.35], [-111.75, 33.36]] };
const drive = { duration: 480, distance: 3701, geometry };
test("driving geometry, miles and ETA must match this exact job, provider and fix", async () => {
  let queried = "";
  const result = await drivingRoute(origin, destination, async (input) => {
    queried = String(input);
    return Response.json({ code: "Ok", routes: [drive] });
  });
  assert.match(queried, /driving\/-111\.75,33\.35;-111\.75,33\.36\?/);
  assert.deepEqual(result, { durationSeconds: 480, distanceMiles: 2.3, path: [origin, destination] });
  retainRoute(trip, result);
  try {
    const snapshot = trackingSnapshot(trip, time);
    assert.equal(snapshot?.eta, stamp(475));
    assert.equal(snapshot?.etaSource, "driving");
    assert.deepEqual(snapshot?.route, [origin, destination]);
    for (const patch of [{ providerId: 12 }, { id: 92 }, { lastLocationUpdate: stamp(-1) }, { serviceLatitude: null }]) {
      const other = trackingSnapshot({ ...trip, ...patch }, time);
      assert.equal(other?.eta, null);
      assert.deepEqual(other?.route, []);
    }
    assert.equal(trackingSnapshot({ ...trip, estimatedArrival: stamp(-1) }, time)?.eta, null);
    assert.equal(trackingSnapshot(trip, time + 85_000)?.providerLocation, null);
  } finally { forgetRoute(trip.id); }
});

test("route outage, malformed directions and legacy ETA never produce fallback estimates", async () => {
  assert.equal(await drivingRoute(origin, destination, async () => { throw new Error("timeout"); }), null);
  assert.equal(await drivingRoute(origin, destination, async () => new Response("", { status: 503 })), null);
  for (const bad of [{ code: "NoRoute" }, { code: "Ok", routes: [{ ...drive, duration: -1 }] }]) {
    assert.equal(await drivingRoute(origin, destination, async () => Response.json(bad)), null);
  }
  const invalid = { ...drive, geometry: { coordinates: [[1, 1], [1, 95]] } };
  const noLine = await drivingRoute(origin, destination, async () => Response.json({ code: "Ok", routes: [invalid] }));
  assert.deepEqual(noLine?.path, []);
  const snapshot = trackingSnapshot({ ...trip, id: 83 }, time);
  assert.deepEqual(snapshot?.providerLocation, origin);
  assert.equal(snapshot?.eta, null);
  assert.equal(snapshot?.distance, null);
});

test("customer GPS and ETA stop at arrival, cancellation, loss of assignment or payment", () => {
  for (const change of [
    { trackingEnabled: false }, { providerId: null }, { isPaid: false }, { paymentStatus: "refunded" },
    { slotReservationReleasedAt: stamp(0) }, { arrivalTime: stamp(0) }, { status: "arrived" },
    { status: "completed" }, { status: "in_progress" }, { status: "assigned" }, { status: "cancelled" },
  ]) {
    const row = { ...trip, ...change };
    assert.equal(trackingSnapshot(row, time), null);
    const safe = customerVisit(row);
    assert.equal(safe.providerLatitude, null);
    assert.equal(safe.providerLongitude, null);
    assert.equal(safe.estimatedArrival, null);
    assert.equal(safe.lastLocationUpdate, null);
  }
});

test("staging job alerts respect provider choice, paid status, territory, radius and reassignment", () => {
  const asleep={...pro,lastHeartbeatAt:new Date(stamp(-7200)),lastLocationUpdate:stamp(-7200)};
  assert.ok(canAlertForOffer(job,asleep,now));
  assert.equal(routeOffer(job,asleep,now),null);
  for (const change of [{currentStatus:"offline"},{currentStatus:"inactive"},{applicationStatus:"pending"},
    {isProvider:false},{confirmed:null},{zips:["85233"]},{weekdays:false},{latitude:34,lastLocationUpdate:stamp(-5)}]) {
    assert.ok(!canAlertForOffer(job,{...asleep,...change},now));
  }
  for (const change of [{status:"cancelled"},{paymentStatus:"failed"},{isPaid:false},{providerId:88},
    {userId:pro.id},{previousProviders:[pro.id]},{date:"2026-12-19"},{serviceLatitude:NaN}]) {
    assert.ok(!canAlertForOffer({...job,...change},asleep,now));
  }
});
