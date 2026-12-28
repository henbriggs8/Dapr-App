import { and, desc, eq } from "drizzle-orm";
import { providerApplicationSetup, providerApplications, users, type Booking } from "@shared/schema";
import { serviceStreetZIP } from "./customer-service-area";
import type { db } from "./db";
import { evaluateProviderEligibility } from "./provider-eligibility";
import { providerHasPassed } from "./provider-marketplace";
import { paidBookingStates, point, validFix } from "./live-tracking";

type Offer = Pick<Booking, "status" | "isPaid" | "paymentStatus" | "providerId" | "userId" | "previousProviders" |
  "serviceLocation" | "serviceLatitude" | "serviceLongitude" | "date" | "fulfillmentMode" | "slotReservationReleasedAt">;

// The same lookup is used for browsing and, under the booking lock, for claiming.
export async function dispatchProvider(executor: Pick<typeof db, "select">, providerId: number) {
  const [profile] = await executor.select({
    id: users.id, isProvider: users.isProvider, currentStatus: users.currentStatus,
    lastHeartbeatAt: users.lastHeartbeatAt, lastLocationUpdate: users.lastLocationUpdate,
    latitude: users.latitude, longitude: users.longitude,
    applicationStatus: providerApplications.applicationStatus, weekdays: providerApplications.availableWeekdays,
    weekends: providerApplications.availableWeekends, confirmed: providerApplicationSetup.serviceAreaConfirmedAt,
    zips: providerApplicationSetup.serviceAreaZipCodes, radius: providerApplicationSetup.maxTravelRadius,
  }).from(users)
    .innerJoin(providerApplications, eq(users.id, providerApplications.userId))
    .leftJoin(providerApplicationSetup, and(eq(users.id, providerApplicationSetup.userId),
      eq(providerApplications.id, providerApplicationSetup.applicationId)))
    .where(eq(users.id, providerId)).orderBy(desc(providerApplications.id)).limit(1);
  return profile;
}

type Pro = Awaited<ReturnType<typeof dispatchProvider>>;
export function routeOffer(job: Offer, pro: Pro | undefined, now = new Date()): {distanceMiles: number | null} | null {
  if (!pro || !evaluateProviderEligibility(pro, {now}).eligible || !pro.confirmed) return null;
  if (!pro.lastHeartbeatAt || pro.lastHeartbeatAt.getTime() > now.getTime() + 5000) return null;
  if (job.status !== "confirmed" || !job.isPaid || job.providerId != null || job.slotReservationReleasedAt ||
      !paidBookingStates.includes(job.paymentStatus ?? "") ||
      job.userId === pro.id || providerHasPassed(job.previousProviders, pro.id)) return null;
  const zip = serviceStreetZIP(job.serviceLocation);
  if (!zip || !pro.zips?.includes(zip)) return null;
  const day = job.fulfillmentMode === "asap" ? now : new Date(`${job.date}T12:00:00-07:00`);
  if (!Number.isFinite(day.getTime())) return null;
  const weekday = new Intl.DateTimeFormat("en-US", {timeZone:"America/Phoenix", weekday:"short"}).format(day);
  if (["Sat","Sun"].includes(weekday) ? !pro.weekends : !pro.weekdays) return null;

  return travelRange(job, pro, now);
}

export function travelRange(
  job: Pick<Offer, "serviceLatitude" | "serviceLongitude">,
  pro: Pick<Pro, "latitude" | "longitude" | "lastLocationUpdate" | "radius">,
  now: Date,
): { distanceMiles: number | null } | null {
  // A saved street without a pin is matched by confirmed ZIP. Never invent mileage.
  if (job.serviceLatitude == null && job.serviceLongitude == null) return {distanceMiles:null};
  const to = point(job.serviceLatitude, job.serviceLongitude);
  const from = point(pro.latitude, pro.longitude);
  if (!to || !from || !validFix(pro.lastLocationUpdate, now.getTime(), 15 * 60_000)) return null;
  const rad = Math.PI / 180;
  const hav = Math.sin((to.lat - from.lat) * rad / 2) ** 2 +
    Math.cos(from.lat * rad) * Math.cos(to.lat * rad) * Math.sin((to.lng - from.lng) * rad / 2) ** 2;
  const miles = 3959 * 2 * Math.asin(Math.sqrt(Math.min(1, hav)));
  if (miles > Math.min(15, pro.radius ?? 15)) return null;
  return {distanceMiles: Math.round(miles * 10) / 10};
}
