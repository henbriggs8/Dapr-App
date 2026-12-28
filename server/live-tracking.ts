import type { Booking } from "@shared/schema";

export type LocationPoint = { lat: number; lng: number };
export const FIX_TTL = 90_000;
// Match the customer booking contract. A processor intent state alone
// does not confirm the order for dispatch.
export const paidBookingStates: string[] = ["paid", "completed"];

export function point(lat: unknown, lng: unknown): LocationPoint | null {
  return typeof lat === "number" && Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    typeof lng === "number" && Number.isFinite(lng) && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0)
    ? {lat,lng} : null;
}

export function validFix(value: unknown, now = Date.now(), ttl = FIX_TTL) {
  if (typeof value !== "string") return false;
  const age = now - Date.parse(value);
  return age >= -5000 && age < ttl;
}

export function readLocation(body: unknown, now = Date.now()) {
  if (!body || typeof body !== "object") return null;
  const {latitude,longitude,capturedAt,accuracy} = body as Record<string,unknown>;
  const coords = point(latitude,longitude);
  if (!coords || (accuracy !== undefined &&
      (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100))) return null;
  // Older provider builds send coordinates only. Never accept a stale timestamp when supplied.
  if (capturedAt !== undefined && !validFix(capturedAt,now)) return null;
  return {...coords, at:new Date(typeof capturedAt === "string" ? Math.min(now,Date.parse(capturedAt)) : now).toISOString()};
}

// A customer's map must reflect the actual capture time, even if a device
// sends an old cached fix after reconnecting. Legacy uploads remain usable
// only for general marketplace discovery.
export function readTripLocation(body: unknown, now = Date.now()) {
  if (!body || typeof body !== "object") return null;
  if (!("capturedAt" in body) || typeof body.capturedAt !== "string" ||
      !/(?:Z|[+-]\d\d:\d\d)$/i.test(body.capturedAt) ||
      !("accuracy" in body) || typeof body.accuracy !== "number") return null;
  return readLocation(body, now);
}

type Drive = { durationSeconds: number; distanceMiles: number; path: LocationPoint[] };
export async function drivingRoute(from: LocationPoint, to: LocationPoint, request = fetch): Promise<Drive | null> {
  const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=simplified&geometries=geojson`;
  try {
    const response = await request(url, {signal: AbortSignal.timeout(4000)});
    if (!response.ok) return null;
    const data = await response.json();
    const route = data?.code === "Ok" ? data.routes?.[0] : null;
    if (!route || !Number.isFinite(route.duration) || route.duration <= 0 || route.duration > 86400 ||
        !Number.isFinite(route.distance) || route.distance < 0) return null;
    const coordinates = route.geometry?.coordinates;
    const path: LocationPoint[] = [];
    if (Array.isArray(coordinates) && coordinates.length <= 2048) {
      for (const pair of coordinates) {
        const coordinate = Array.isArray(pair) && point(pair[1],pair[0]);
        if (!coordinate) { path.length = 0; break; }
        path.push(coordinate);
      }
    }
    return {durationSeconds: Math.ceil(route.duration), distanceMiles: Math.round(route.distance / 1609.344 * 10) / 10,
      path: path.length >= 2 ? path : []};
  } catch {
    // A road-service outage must not turn a straight-line distance into a promised ETA.
    return null;
  }
}

type Visit = Pick<Booking,"id"|"providerId"|"status"|"isPaid"|"paymentStatus"|"trackingEnabled"|"serviceLatitude"|
  "serviceLongitude"|"providerLatitude"|"providerLongitude"|"lastLocationUpdate"|"estimatedArrival"|
  "distanceToCustomer"|"arrivalTime"|"slotReservationReleasedAt">;

export function traveling(b: Visit) {
  return b.isPaid && paidBookingStates.includes(b.paymentStatus ?? "") &&
    b.status === "on_the_way" && !!b.providerId && !!b.trackingEnabled && !b.arrivalTime && !b.slotReservationReleasedAt;
}

// Route geometry is optional, bounded and ephemeral. A different worker can
// still return the current GPS fix without presenting an unverified estimate.
const routes = new Map<number, {provider: number; stamp: string; drive: Drive; timer: NodeJS.Timeout}>();
export function forgetRoute(id: number) {
  const existing = routes.get(id);
  if (existing) clearTimeout(existing.timer);
  routes.delete(id);
}
export function retainRoute(booking: Visit, drive: Drive | null) {
  const {id,providerId,lastLocationUpdate} = booking;
  forgetRoute(id);
  if (!traveling(booking) || !providerId || !lastLocationUpdate || !drive) return;
  if (routes.size >= 256) forgetRoute(routes.keys().next().value!);
  const timer = setTimeout(() => routes.delete(id), FIX_TTL).unref();
  routes.set(id,{provider:providerId, stamp:lastLocationUpdate, drive, timer});
}

export function trackingSnapshot(b: Visit, now = Date.now()) {
  if (!traveling(b)) return null;
  const target = point(b.serviceLatitude,b.serviceLongitude);
  const fresh = validFix(b.lastLocationUpdate,now);
  const origin = fresh ? point(b.providerLatitude,b.providerLongitude) : null;
  const record = routes.get(b.id);
  const drive = origin && target && record?.provider === b.providerId && record?.stamp === b.lastLocationUpdate
    ? record?.drive : null;
  const eta = drive && b.estimatedArrival && Date.parse(b.estimatedArrival) > now ? b.estimatedArrival : null;
  return {
    bookingId:b.id, providerId:b.providerId, providerLocation:origin, customerLocation:target,
    lastUpdate:b.lastLocationUpdate, eta, distance:drive?.distanceMiles ?? null,
    etaSource:eta ? "driving" : null, route:drive?.path ?? [],
  };
}

// Do not leak a previous trip's GPS through booking history or an alternate endpoint.
export function customerVisit(b: Booking) {
  const current = trackingSnapshot(b);
  return {...b, providerLatitude:current?.providerLocation?.lat ?? null, providerLongitude:current?.providerLocation?.lng ?? null,
    lastLocationUpdate:current?.lastUpdate ?? null, estimatedArrival:current?.eta ?? null, distanceToCustomer:current?.distance ?? null};
}
