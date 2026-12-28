import { and, asc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { bookings, notificationEvents, pushDevices, services, users, vehicles } from "@shared/schema";
import { db } from "./db";
import { sendPaidBookingEmail } from "./email-service";
import { DatabasePushDeviceRepository, type PushEnvironment } from "./push-device-repository";
import { PushService } from "./push-service";
import { canAlertForOffer, dispatchProvider, routeOffer } from "./garage-routing";
import { alertLifetime, providerAPNSMode, sandboxPrefix, sendStagingAlert } from "./staging-provider-apns";

const STALE_PROCESSING_MS = 10 * 60 * 1000;
const FAILURE_SUMMARY_MAX_LENGTH = 500;
const RETRY_CAP_MS = 60 * 60 * 1000;
const SUPPORTED_NOTIFICATION_TYPES = [
  "paid_booking_admin",
  "provider_job_available_fanout",
  "provider_job_available",
  "provider_job_assigned",
  "provider_job_cancelled",
] as const;
/** Provider delivery types gated by PROVIDER_NOTIFICATION_DISPATCH_ENABLED.
 * They cover provider.job_available (fanout + per-provider), provider.job_assigned,
 * and provider.job_cancelled. paid_booking_admin is intentionally excluded. */
const PROVIDER_NOTIFICATION_TYPES = [
  "provider_job_available_fanout",
  "provider_job_available",
  "provider_job_assigned",
  "provider_job_cancelled",
] as const;

function pushEnvironment(): PushEnvironment {
  const configured = process.env.PUSH_NOTIFICATION_ENVIRONMENT;
  if (configured === "production" || configured === "development") return configured;
  return process.env.NODE_ENV === "production" ? "production" : "development";
}

export function isPaidBookingNotificationDispatchEnabled(): boolean {
  const configured = process.env.BOOKING_NOTIFICATION_DISPATCH_ENABLED?.trim().toLowerCase();
  // Preserve the existing notification behavior unless an operator explicitly
  // disables delivery. Events are always recorded, independently of this gate.
  return !["false", "0", "off", "no"].includes(configured ?? "");
}

/** Provider push delivery is a controlled rollout: it stays OFF unless an
 * operator explicitly enables it. When off, provider outbox rows are never
 * claimed — they remain pending/retryable and are not marked sent or failed.
 * The paid-booking admin email is governed only by
 * BOOKING_NOTIFICATION_DISPATCH_ENABLED and is unaffected by this switch. */
export function isProviderNotificationDispatchEnabled(): boolean {
  const configured = process.env.PROVIDER_NOTIFICATION_DISPATCH_ENABLED?.trim().toLowerCase();
  return ["true", "1", "on", "yes"].includes(configured ?? "");
}

function claimableNotificationTypes(): string[] {
  return isProviderNotificationDispatchEnabled()
    ? [...SUPPORTED_NOTIFICATION_TYPES]
    : SUPPORTED_NOTIFICATION_TYPES.filter(
        type => !(PROVIDER_NOTIFICATION_TYPES as readonly string[]).includes(type),
      );
}

function safeErrorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/g, " ").slice(0, FAILURE_SUMMARY_MAX_LENGTH);
}

/** Claims one pending/failed or stale-processing delivery without allowing a
 * second process to send it concurrently. */
async function claimNextDelivery(filter: SQL) {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const [candidate] = await db
    .select({ id: notificationEvents.id })
    .from(notificationEvents)
    .where(and(
      filter,
      or(
        and(eq(notificationEvents.status, "pending"), or(lt(notificationEvents.nextAttemptAt, now), sql`${notificationEvents.nextAttemptAt} IS NULL`)),
        and(eq(notificationEvents.status, "failed"), or(lt(notificationEvents.nextAttemptAt, now), sql`${notificationEvents.nextAttemptAt} IS NULL`)),
        and(eq(notificationEvents.status, "processing"), lt(notificationEvents.lastAttemptedAt, staleBefore)),
      ),
    ))
    .orderBy(asc(notificationEvents.createdAt))
    .limit(1);
  if (!candidate) return undefined;

  const claimToken = randomUUID();
  const [claimed] = await db.update(notificationEvents).set({
    status: "processing",
    attemptCount: sql`${notificationEvents.attemptCount} + 1`,
    firstAttemptedAt: sql`coalesce(${notificationEvents.firstAttemptedAt}, ${now})`,
    lastAttemptedAt: now,
    nextAttemptAt: null,
    claimToken,
    errorMessage: null,
  }).where(and(
    eq(notificationEvents.id, candidate.id), filter,
    or(
        and(eq(notificationEvents.status, "pending"), or(lt(notificationEvents.nextAttemptAt, now), sql`${notificationEvents.nextAttemptAt} IS NULL`)),
        and(eq(notificationEvents.status, "failed"), or(lt(notificationEvents.nextAttemptAt, now), sql`${notificationEvents.nextAttemptAt} IS NULL`)),
      and(eq(notificationEvents.status, "processing"), lt(notificationEvents.lastAttemptedAt, staleBefore)),
    ),
  )).returning();
  // The conditional UPDATE is the claim; a competing process returns no row.
  return claimed ? { ...claimed, claimToken } : undefined;
}

async function sendAdminEmail(event: typeof notificationEvents.$inferSelect) {
  if (!event.bookingId) throw new Error("Paid booking notification is missing its booking ID");
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, event.bookingId)).limit(1);
  if (!booking) throw new Error("Booking no longer exists");
  const [customer] = await db.select().from(users).where(eq(users.id, booking.userId)).limit(1);
  const [service] = await db.select().from(services).where(eq(services.id, booking.serviceId)).limit(1);
  const [vehicle] = booking.vehicleId
    ? await db.select().from(vehicles).where(eq(vehicles.id, booking.vehicleId)).limit(1)
    : [];
  const [provider] = booking.providerId
    ? await db.select().from(users).where(eq(users.id, booking.providerId)).limit(1)
    : [];
  const paymentReference = typeof event.metadata === "object" && event.metadata && "paymentReference" in event.metadata
    ? String((event.metadata as Record<string, unknown>).paymentReference)
    : booking.stripeSessionId || booking.paymentId || null;
  const siteUrl = process.env.SITE_URL || "https://autodapr.com";
  return sendPaidBookingEmail({
    bookingId: booking.id,
    customerName: customer?.name || customer?.username || customer?.email || "Unknown customer",
    customerEmail: customer?.email,
    customerPhone: customer?.phone,
    serviceLocation: booking.serviceLocation,
    serviceName: service?.name,
    amountPaidCents: booking.amount ?? (booking.totalPrice != null ? Math.round(booking.totalPrice * 100) : null),
    date: booking.date,
    time: booking.time,
    priceTier: booking.priceTier,
    addOns: Array.isArray(booking.addOns) ? booking.addOns : [],
    vehicle: vehicle ? [vehicle.year, vehicle.make, vehicle.model, vehicle.color].filter(Boolean).join(" ") : null,
    providerName: provider?.name || provider?.username || null,
    bookingStatus: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentReference,
    paymentConfirmedAt: booking.paymentDate,
    adminBookingUrl: `${siteUrl.replace(/\/$/, "")}/admin?booking=${booking.id}`,
    idempotencyKey: event.idempotencyKey,
    recipient: event.recipient,
  });
}

async function fanOutAvailableJob(event: typeof notificationEvents.$inferSelect) {
  if (!event.bookingId) throw new Error("Provider job event is missing its booking ID");
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, event.bookingId)).limit(1);
  if (!booking || !booking.isPaid || booking.status !== "confirmed" || booking.providerId) {
    return { messageId: "skipped:not-available" };
  }
  const candidates = await db.select({ id: users.id })
    .from(users).where(and(eq(users.isProvider, true),eq(users.currentStatus,"online")));
  let inserted = 0;
  for (const provider of candidates) {
    if (!routeOffer(booking, await dispatchProvider(db, provider.id))) continue;
    const result = await db.insert(notificationEvents).values({
      eventType: "provider.job_available",
      bookingId: booking.id,
      userId: booking.userId,
      providerId: provider.id,
      recipient: `provider:${provider.id}`,
      channel: "push",
      provider: "firebase",
      notificationType: "provider_job_available",
      status: "pending",
      idempotencyKey: `provider.job_available:${booking.id}:provider:${provider.id}`,
      metadata: { event: "provider.job_available", bookingId: String(booking.id) },
    }).onConflictDoNothing({ target: notificationEvents.idempotencyKey }).returning({ id: notificationEvents.id });
    inserted += result.length;
  }
  return { messageId: `fanout:${inserted}` };
}

async function sendProviderPush(event: typeof notificationEvents.$inferSelect) {
  if (!event.bookingId || !event.providerId) throw new Error("Provider push is missing its booking or provider ID");
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, event.bookingId)).limit(1);
  if (!booking) return { messageId: "skipped:missing-booking" };
  if (event.notificationType === "provider_job_available") {
    if (!routeOffer(booking, await dispatchProvider(db, event.providerId))) {
      return { messageId: "skipped:no-longer-eligible" };
    }
  } else if (event.notificationType === "provider_job_assigned" && booking.providerId !== event.providerId) {
    return { messageId: "skipped:reassigned" };
  }
  const content = event.notificationType === "provider_job_cancelled"
    ? { title: "Booking cancelled", body: "An assigned booking was cancelled." }
    : event.notificationType === "provider_job_assigned"
      ? { title: "New assignment", body: "A booking has been assigned to you." }
      : { title: "New job available", body: "A nearby paid job is available." };
  const result = await new PushService(new DatabasePushDeviceRepository()).send({
    userId: event.providerId,
    appType: "provider",
    environment: pushEnvironment(),
    ...content,
    data: { event: event.eventType, bookingId: String(event.bookingId) },
  });
  if (result.failed > 0) throw new Error(`Provider push failed for ${result.failed} device(s)`);
  return { messageId: result.delivered > 0 ? `firebase:${result.delivered}` : "skipped:no-device" };
}

async function sendClaimedDelivery(event: typeof notificationEvents.$inferSelect) {
  if (event.notificationType === "paid_booking_admin") return sendAdminEmail(event);
  if (event.notificationType === "provider_job_available_fanout") return fanOutAvailableJob(event);
  return sendProviderPush(event);
}

// Separate queue types keep old Firebase jobs, customer notifications and admin
// email out of staging delivery. Never include a token in metadata or logs.
export async function deliverStagingOffer(
  event: typeof notificationEvents.$inferSelect,
  send = sendStagingAlert,
) {
  if (providerAPNSMode() !== "sandbox" || event.provider !== "apns-sandbox" ||
      event.channel !== "push" || event.eventType !== "provider.job_available" || !event.bookingId) {
    throw new Error("Staging offer channel disabled");
  }
  const expires = event.createdAt.getTime() + alertLifetime;
  if (expires <= Date.now()) return {messageId:"skipped:expired"};
  const [job] = await db.select().from(bookings).where(eq(bookings.id, event.bookingId)).limit(1);
  if (!job?.isPaid || job.status !== "confirmed" || job.providerId != null) return {messageId:"skipped:unavailable"};
  const deviceFilter = and(eq(pushDevices.appType, "provider"), eq(pushDevices.platform, "ios"),
    eq(pushDevices.environment, "development"), eq(pushDevices.notificationsEnabled, true),
    sql`${pushDevices.fcmToken} LIKE ${sandboxPrefix + "%"}`);
  if (event.notificationType === "staging_offer_fanout") {
    const devices = await db.select({id:pushDevices.id, userId:pushDevices.userId}).from(pushDevices)
      .innerJoin(users, eq(users.id, pushDevices.userId))
      .where(and(deviceFilter, eq(users.currentStatus, "online"), eq(users.isProvider, true)));
    let queued = 0;
    for (const device of devices) {
      if (!canAlertForOffer(job, await dispatchProvider(db, device.userId))) continue;
      const rows = await db.insert(notificationEvents).values({
        eventType:event.eventType, bookingId:job.id, userId:job.userId, providerId:device.userId,
        recipient:"device:" + device.id, channel:"push", provider:"apns-sandbox",
        notificationType:"staging_offer_device", status:"pending", createdAt:event.createdAt,
        idempotencyKey:"apns-sandbox:" + job.id + ":" + device.id, metadata:{deviceId:device.id},
      }).onConflictDoNothing({target:notificationEvents.idempotencyKey}).returning({id:notificationEvents.id});
      queued += rows.length;
    }
    return {messageId:"sandbox-queued:" + queued};
  }
  const deviceId = (event.metadata as {deviceId?: number} | null)?.deviceId;
  if (event.notificationType !== "staging_offer_device" || !event.providerId || !deviceId ||
      !Number.isSafeInteger(deviceId) || !canAlertForOffer(job, await dispatchProvider(db, event.providerId))) {
    return {messageId:"skipped:ineligible"};
  }
  // Re-read the device on every attempt. A sign-out or account transfer invalidates the claim.
  const owned = and(deviceFilter, eq(pushDevices.id, deviceId), eq(pushDevices.userId, event.providerId));
  const [device] = await db.select({token:pushDevices.fcmToken}).from(pushDevices).where(owned);
  if (!device) return {messageId:"skipped:device"};
  const result = await send(device.token.slice(sandboxPrefix.length), job.id, expires);
  if (result === "invalid") {
    await db.update(pushDevices).set({notificationsEnabled:false, updatedAt:new Date()}).where(owned);
    return {messageId:"skipped:invalid-device"};
  }
  return {messageId:"apns-sandbox:accepted"};
}

let sendingStagingAlerts = false;
export async function dispatchStagingOffers() {
  if (providerAPNSMode() !== "sandbox" || sendingStagingAlerts) return;
  sendingStagingAlerts = true;
  try {
    await dispatchNotificationBatch(and(
      eq(notificationEvents.provider, "apns-sandbox"), eq(notificationEvents.channel, "push"),
      eq(notificationEvents.eventType, "provider.job_available"),
      inArray(notificationEvents.notificationType, ["staging_offer_fanout", "staging_offer_device"]),
    )!, event => deliverStagingOffer(event), 25);
  } finally {
    sendingStagingAlerts = false;
  }
}

/** Runs a bounded outbox pass. It is safe to call after every paid transition
 * and on a timer; the durable claim and idempotency key do the deduplication. */
export async function dispatchPaidBookingNotifications(
  limit = 10,
  deliver: (event: typeof notificationEvents.$inferSelect) => Promise<{ messageId: string }> = sendClaimedDelivery,
): Promise<void> {
  return dispatchNotificationBatch(inArray(notificationEvents.notificationType, claimableNotificationTypes()), deliver, limit);
}

export async function dispatchNotificationBatch(filter: SQL,
  deliver: (event: typeof notificationEvents.$inferSelect) => Promise<{ messageId: string }>, limit = 10) {
  for (let i = 0; i < limit; i += 1) {
    const event = await claimNextDelivery(filter);
    if (!event) return;
    // Recheck the provider rollout gate after the claim: the flag may have
    // been disabled between selection and delivery. Release the row untouched
    // (pending, attempt not counted) instead of attempting provider delivery.
    if (
      (PROVIDER_NOTIFICATION_TYPES as readonly string[]).includes(event.notificationType)
      && !isProviderNotificationDispatchEnabled()
    ) {
      await db.update(notificationEvents).set({
        status: "pending",
        attemptCount: sql`greatest(${notificationEvents.attemptCount} - 1, 0)`,
        claimToken: null,
      }).where(and(eq(notificationEvents.id, event.id), eq(notificationEvents.status, "processing"), eq(notificationEvents.claimToken, event.claimToken)));
      continue;
    }
    try {
      const { messageId } = await deliver(event);
      await db.update(notificationEvents).set({
        status: "sent",
        providerMessageId: messageId,
        errorMessage: null,
        sentAt: new Date(),
        claimToken: null,
      }).where(and(eq(notificationEvents.id, event.id), eq(notificationEvents.status, "processing"), eq(notificationEvents.claimToken, event.claimToken)));
      if (event.provider === "apns-sandbox") {
        console.log(`[notification] ${event.notificationType} ${messageId} (event ${event.id})`);
      } else {
        console.log(`[notification] ${event.notificationType} delivered (event ${event.id})`);
      }
    } catch (error) {
      const sandbox = event.provider === "apns-sandbox";
      const summary = sandbox && !(error instanceof Error && /^Staging APNs request failed \(HTTP \d{3}\)$/.test(error.message))
        ? "Sandbox alert dispatch failed" : safeErrorSummary(error);
      const delayMs = sandbox ? 5_000 * (2 ** Math.min(event.attemptCount, 4))
        : Math.min(RETRY_CAP_MS, 30_000 * (2 ** Math.min(event.attemptCount, 7)));
      await db.update(notificationEvents).set({
        status: "failed",
        errorMessage: summary,
        failedAt: new Date(),
        nextAttemptAt: new Date(Date.now() + delayMs),
        claimToken: null,
      }).where(and(eq(notificationEvents.id, event.id), eq(notificationEvents.status, "processing"), eq(notificationEvents.claimToken, event.claimToken)));
      console.error(`[notification] ${event.notificationType} failed (event ${event.id}):`, summary);
    }
  }
}

/** The single safe entry point for both the API process and a scheduled
 * deployment. When disabled, it intentionally leaves pending rows untouched. */
export async function runPaidBookingNotificationDispatch(
  deliver?: (event: typeof notificationEvents.$inferSelect) => Promise<{ messageId: string }>,
): Promise<{ enabled: boolean }> {
  if (!isPaidBookingNotificationDispatchEnabled()) {
    console.info("[notification] Dispatcher is disabled by BOOKING_NOTIFICATION_DISPATCH_ENABLED.");
    return { enabled: false };
  }
  await dispatchPaidBookingNotifications(10, deliver);
  return { enabled: true };
}

export async function getBookingNotificationEvents(bookingId: number) {
  return db.select().from(notificationEvents)
    .where(eq(notificationEvents.bookingId, bookingId))
    .orderBy(asc(notificationEvents.createdAt));
}
