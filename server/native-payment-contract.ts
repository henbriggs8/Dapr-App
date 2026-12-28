import { requireMatchingAddress, vehicleSummary } from "./garage-records";
import { requireServiceAddress } from "./customer-service-area";
import { requireGarageIntake } from "./garage-release";
import { stagingStripePublishableKey } from "./runtime-policy";
import { providerAPNSMode } from "./staging-provider-apns";
import { requireRebookSelection, rebookWindows, scheduledCapacityLock, scheduledProviderCapacity, scheduledStartIsFuture, type RebookingContext } from "./rebooking";
import { requireBookableService } from "./service-catalog";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { ADD_ONS_BY_ID, resolveBookingAddOns } from "@shared/add-ons";
import { bookingQuotes, bookings, notificationEvents, referrals, savedAddresses, services, timeSlots, users, vehicles, type Booking } from "@shared/schema";
import { db } from "./db";
import { NativeContractError } from "./native-contract-error";
import { assertBookingPaymentOpen } from "./booking-cancellation";
import { applyPromoCode, calculateQuoteDiscounts, resolvePromoCode, type PromoCodeDefinition } from "./promo-codes";

export { NativeContractError } from "./native-contract-error";

const QUOTE_TTL_MS = 15 * 60 * 1000;
const PAYMENT_TTL_MS = 30 * 60 * 1000;
const REFERRAL_DISCOUNT_CENTS = 2_000;

function paidBookingOutboxRows(booking: Booking, paymentReference: string) {
  return [{
    eventType: "booking.payment_completed",
    bookingId: booking.id,
    userId: booking.userId,
    providerId: booking.providerId,
    recipient: process.env.BOOKING_NOTIFICATION_EMAIL || "henry@autodapr.com",
    channel: "email",
    provider: "resend",
    notificationType: "paid_booking_admin",
    status: "pending",
    idempotencyKey: `booking.payment_completed:${booking.id}:admin`,
    metadata: { paymentReference },
  }, {
    eventType: "provider.job_available",
    bookingId: booking.id,
    userId: booking.userId,
    providerId: null,
    recipient: "provider_marketplace",
    channel: "push",
    provider: providerAPNSMode() === "sandbox" ? "apns-sandbox" : "firebase",
    notificationType: providerAPNSMode() === "sandbox" ? "staging_offer_fanout" : "provider_job_available_fanout",
    status: "pending",
    idempotencyKey: `booking.payment_completed:${booking.id}:provider_job_available`,
    metadata: { event: "provider.job_available", bookingId: String(booking.id) },
  }];
}

const nativeQuoteCommonSchema = z.object({
  serviceId: z.number().int().positive(),
  vehicleId: z.number().int().positive(),
  savedAddressId: z.number().int().positive().optional(),
  serviceLocation: z.string().trim().min(1),
  serviceLocationType: z.enum(["home", "work", "other"]),
  serviceLatitude: z.number().finite().nullable().optional(),
  serviceLongitude: z.number().finite().nullable().optional(),
  addOnIds: z.array(z.string()).default([]),
  applyReferralCredits: z.boolean().default(true),
  promoCode: z.string().trim().min(1).max(64).optional(),
});

export const nativeQuoteRequestSchema = z.discriminatedUnion("fulfillmentMode", [
  nativeQuoteCommonSchema.extend({
    fulfillmentMode: z.literal("asap"),
    timeSlotId: z.null().optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    time: z.string().trim().min(1).optional(),
  }),
  nativeQuoteCommonSchema.extend({
    fulfillmentMode: z.literal("scheduled"),
    timeSlotId: z.number().int().positive(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().trim().min(1),
  }),
]);

export type NativeQuoteRequest = z.infer<typeof nativeQuoteRequestSchema>;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function bookingReference(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let value = "DAPR-";
  for (let i = 0; i < 6; i++) value += chars[Math.floor(Math.random() * chars.length)];
  return value;
}

function dateInPhoenix(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Phoenix",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

type NativeQuote = typeof bookingQuotes.$inferSelect & {
  promoCode: string | null;
  promoDiscountCents: number;
  promoDiscountLabel: string | null;
  discountMessage: string | null;
};

function withPromoMetadata(
  quote: typeof bookingQuotes.$inferSelect,
  promo: PromoCodeDefinition | null,
): NativeQuote {
  const application = promo ? applyPromoCode(promo, quote.subtotalCents) : null;
  return {
    ...quote,
    promoCode: application?.promoCode ?? null,
    promoDiscountCents: promo ? Math.max(0, quote.subtotalCents - quote.totalAmountCents) : 0,
    promoDiscountLabel: application?.promoDiscountLabel ?? null,
    discountMessage: application?.discountMessage ?? null,
  };
}

export function serializeQuote(quote: NativeQuote) {
  return {
    quoteId: quote.id,
    supportsPaymentRecovery: true,
    stagingPublishableKey: stagingStripePublishableKey(),
    estimatedDurationMinutes: quote.scheduledDurationMinutes,
    serviceId: quote.serviceId,
    timeSlotId: quote.timeSlotId,
    vehicleId: quote.vehicleId,
    addOns: quote.addOns,
    subtotalCents: quote.subtotalCents,
    promoCode: quote.promoCode,
    promoDiscountCents: quote.promoDiscountCents,
    promoDiscountLabel: quote.promoDiscountLabel,
    discountMessage: quote.discountMessage,
    referralDiscountCents: quote.referralDiscountCents,
    referralCreditAppliedCents: quote.referralCreditAppliedCents,
    feesCents: 0,
    taxesCents: 0,
    totalAmountCents: quote.totalAmountCents,
    currency: "usd",
    expiresAt: quote.expiresAt,
    fulfillmentMode: quote.fulfillmentMode,
  };
}

export async function createNativeQuote(userId: number, idempotencyKey: string, raw: unknown, rebooking?: RebookingContext) {
  const input = nativeQuoteRequestSchema.parse(raw);
  const promo = resolvePromoCode(input.promoCode);
  const requestFingerprint = fingerprint(rebooking ? { input, rebooking } : input);
  const catalog = await db.select().from(services).orderBy(asc(services.id));
  const service = catalog.find(s => s.id === input.serviceId);
  requireBookableService(service, catalog);
  const zip = requireServiceAddress(input.serviceLocation);
  const [existing] = await db.select().from(bookingQuotes).where(and(
    eq(bookingQuotes.userId, userId),
    eq(bookingQuotes.idempotencyKey, idempotencyKey),
  )).limit(1);
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      throw new NativeContractError(409, "IDEMPOTENCY_CONFLICT", "This idempotency key was already used for a different quote request.");
    }
    return withPromoMetadata(existing, promo);
  }

  requireGarageIntake(input.savedAddressId, !!rebooking);
  if (rebooking) {
    if (input.fulfillmentMode !== "scheduled") throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "Choose a published appointment.");
    const { address } = await requireRebookSelection(db, userId, { ...input, ...rebooking });
    if (input.serviceLocation !== address.address) throw new NativeContractError(409, "ADDRESS_CHANGED", "Your saved address changed. Review it again.");
    input.serviceLocationType = address.label === "home" || address.label === "work" ? address.label : "other";
    input.savedAddressId = address.id;
  }

  if (input.savedAddressId != null) {
    const [saved] = await db.select().from(savedAddresses).where(and(
      eq(savedAddresses.userId, userId), eq(savedAddresses.id, input.savedAddressId)));
    const address = requireMatchingAddress(saved, userId, input.serviceLocation);
    input.serviceLocationType = address.label === "home" || address.label === "work" ? address.label : "other";
    input.serviceLatitude = address.latitude;
    input.serviceLongitude = address.longitude;
  }
  const [vehicle] = await db.select().from(vehicles).where(eq(vehicles.id, input.vehicleId)).limit(1);
  if (!vehicle || vehicle.userId !== userId) throw new NativeContractError(403, "VEHICLE_ACCESS_DENIED", "Vehicle does not belong to this account.");
  const uniqueAddOnIds = input.addOnIds.filter((id, index, ids) => ids.indexOf(id) === index);
  const invalidAddOnIds = uniqueAddOnIds.filter(id => !ADD_ONS_BY_ID[id]);
  if (invalidAddOnIds.length) throw new NativeContractError(400, "INVALID_ADD_ON", `Unknown add-on IDs: ${invalidAddOnIds.join(", ")}`);
  const resolved = resolveBookingAddOns(uniqueAddOnIds);
  const subtotalCents = Math.round((service.price + resolved.addOnTotal) * 100);

  let timeSlotId: number | null = null;
  let windowEndTime: string | undefined;
  let quoteDate: string;
  let quoteTime: string;
  if (input.fulfillmentMode === "scheduled") {
    const [slot] = input.savedAddressId != null
      ? await rebookWindows(db, zip, service.duration + resolved.addOnDurationMinutes, input.vehicleId, input.timeSlotId)
      : await db.select().from(timeSlots).where(eq(timeSlots.id, input.timeSlotId)).limit(1);
    if (!slot || !slot.isPublished || !slot.isAvailable || slot.currentBookings >= slot.maxBookings) {
      throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "The selected published time slot is no longer available.");
    }
    if (slot.date !== input.date) throw new NativeContractError(400, "SLOT_DATE_MISMATCH", "The selected time slot does not match the booking date.");
    if (slot.startTime !== input.time) throw new NativeContractError(400, "SLOT_TIME_MISMATCH", "The selected time slot does not match the booking time.");
    timeSlotId = input.timeSlotId;
    windowEndTime = slot.endTime;
    quoteDate = input.date;
    quoteTime = input.time;
  } else {
    // ASAP requests wait for the next available pro, regardless of live supply.
    timeSlotId = null;
    quoteDate = dateInPhoenix(new Date());
    quoteTime = "ASAP";
  }

  let availableReferralDiscountCents = 0;
  let referralCreditBalanceCents = 0;
  if (!promo) {
    const [priorPaid] = await db.select({ id: bookings.id }).from(bookings).where(and(
      eq(bookings.userId, userId), eq(bookings.isPaid, true),
    )).limit(1);
    const [availableReferral] = priorPaid ? [] : await db.select({ id: referrals.id }).from(referrals).where(and(
      eq(referrals.referredUserId, userId), eq(referrals.discountStatus, "available"),
    )).limit(1);
    availableReferralDiscountCents = availableReferral ? REFERRAL_DISCOUNT_CENTS : 0;
    const [user] = await db.select({ credit: users.referralCreditBalanceCents }).from(users).where(eq(users.id, userId)).limit(1);
    referralCreditBalanceCents = user?.credit ?? 0;
  }
  const discountCalculation = calculateQuoteDiscounts({
    subtotalCents,
    promo,
    availableReferralDiscountCents,
    referralCreditBalanceCents,
    applyReferralCredits: input.applyReferralCredits,
  });
  const {
    referralDiscountCents,
    referralCreditAppliedCents,
    totalAmountCents,
  } = discountCalculation;
  const now = new Date();
  const [quote] = await db.insert(bookingQuotes).values({
    scheduledDurationMinutes: service.duration + resolved.addOnDurationMinutes,
    rebooking: rebooking ? { ...rebooking, windowEndTime, promoCode: promo?.code } : null,
    id: randomUUID(), userId, idempotencyKey, requestFingerprint,
    serviceId: input.serviceId, timeSlotId, vehicleId: input.vehicleId,
    savedAddressId: input.savedAddressId, vehicleSummary: vehicleSummary(vehicle),
    serviceLocation: input.serviceLocation, serviceLocationType: input.serviceLocationType,
    serviceLatitude: input.serviceLatitude ?? null, serviceLongitude: input.serviceLongitude ?? null,
    date: quoteDate, time: quoteTime, priceTier: service.category,
    addOnIds: uniqueAddOnIds, addOns: resolved.addOns,
    subtotalCents, referralDiscountCents, referralCreditAppliedCents, totalAmountCents,
    fulfillmentMode: input.fulfillmentMode,
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + QUOTE_TTL_MS).toISOString(),
  }).onConflictDoNothing({ target: [bookingQuotes.userId, bookingQuotes.idempotencyKey] }).returning();
  if (quote) return withPromoMetadata(quote, promo);
  const [winner] = await db.select().from(bookingQuotes).where(and(eq(bookingQuotes.userId, userId), eq(bookingQuotes.idempotencyKey, idempotencyKey)));
  if (!winner || winner.requestFingerprint !== requestFingerprint) throw new NativeContractError(409, "IDEMPOTENCY_CONFLICT", "Checkout details changed. Refresh the quote.");
  return withPromoMetadata(winner, promo);
}

export async function createBookingFromQuote(userId: number, quoteId: string, idempotencyKey: string): Promise<Booking> {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${userId})`);
    const [existing] = await tx.select().from(bookings).where(eq(bookings.bookingIdempotencyKey, idempotencyKey)).limit(1);
    if (existing) {
      if (existing.quoteId !== quoteId || existing.userId !== userId) throw new NativeContractError(409, "IDEMPOTENCY_CONFLICT", "This idempotency key was used for another booking.");
      return existing;
    }
    const [quote] = await tx.select().from(bookingQuotes).where(and(eq(bookingQuotes.id, quoteId), eq(bookingQuotes.userId, userId))).limit(1);
    if (!quote) throw new NativeContractError(404, "QUOTE_NOT_FOUND", "Quote not found.");
    if (quote.bookingId) {
      const [booking] = await tx.select().from(bookings).where(eq(bookings.id, quote.bookingId)).limit(1);
      if (booking) return booking;
    }
    // Recheck inside the reservation transaction. A pre-pause quote cannot take
    // a new slot, but retrying a committed booking above must return the original.
    requireGarageIntake(quote.savedAddressId, !!quote.rebooking);
    // The account lock above serializes fresh quotes across devices. Replays of
    // the same key/quote returned above, before checking for another open hold.
    if (quote.savedAddressId != null) {
      const [open] = await tx.select({ pendingId: bookings.id }).from(bookings).where(and(
        eq(bookings.userId, userId), eq(bookings.vehicleId, quote.vehicleId),
        eq(bookings.serviceId, quote.serviceId), eq(bookings.status, "awaiting_payment"),
        quote.timeSlotId == null ? isNull(bookings.timeSlotId) : eq(bookings.timeSlotId, quote.timeSlotId),
        eq(bookings.isPaid, false), isNull(bookings.slotReservationReleasedAt),
        sql`${bookings.quoteId} is not null and ${bookings.paymentStatus} in ('pending','payment_pending')`,
      )).limit(1);
      if (open) throw new NativeContractError(409, "CHECKOUT_PENDING", "Check the existing payment in Bookings first.");
    }
    if (quote.fulfillmentMode === "scheduled") await tx.execute(scheduledCapacityLock);
    if (new Date(quote.expiresAt).getTime() <= Date.now()) throw new NativeContractError(410, "QUOTE_EXPIRED", "Quote has expired.");

    const catalog = await tx.select().from(services).orderBy(asc(services.id));
    const service = catalog.find(s => s.id === quote.serviceId);
    requireBookableService(service, catalog);
    const zip = requireServiceAddress(quote.serviceLocation);
    if (quote.savedAddressId != null) {
      const [saved] = await tx.select().from(savedAddresses).where(and(
        eq(savedAddresses.id, quote.savedAddressId), eq(savedAddresses.userId, userId)));
      const current = requireMatchingAddress(saved, userId, quote.serviceLocation);
      if ((current.latitude ?? null) !== quote.serviceLatitude || (current.longitude ?? null) !== quote.serviceLongitude) {
        throw new NativeContractError(409, "ADDRESS_CHANGED", "The service pin changed. Review a new quote.");
      }
    }

    const extras = resolveBookingAddOns(quote.addOnIds);
    const scheduledMinutes = service.duration + extras.addOnDurationMinutes;
    if (quote.savedAddressId != null && Math.round((service.price + extras.addOnTotal) * 100) !== quote.subtotalCents) {
      throw new NativeContractError(409, "QUOTE_STALE", "The service price changed. Review a new quote.");
    }
    if (quote.scheduledDurationMinutes != null && quote.scheduledDurationMinutes !== scheduledMinutes) {
      throw new NativeContractError(409, "QUOTE_STALE", "Service duration changed. Review the updated appointment.");
    }
    const now = new Date();
    if (quote.rebooking) {
      const addOnIds = z.array(z.string()).parse(quote.addOnIds);
      const { address } = await requireRebookSelection(tx, userId, {
        ...quote.rebooking, vehicleId: quote.vehicleId, serviceId: quote.serviceId, addOnIds,
      });
      if (address.address !== quote.serviceLocation) throw new NativeContractError(409, "ADDRESS_CHANGED", "Your address changed. Review a new quote.");
      const subtotal = Math.round((service.price + resolveBookingAddOns(addOnIds).addOnTotal) * 100);
      const promo = resolvePromoCode(quote.rebooking.promoCode);
      if (subtotal !== quote.subtotalCents || (promo && applyPromoCode(promo, subtotal).totalAmountCents !== quote.totalAmountCents)) {
        throw new NativeContractError(409, "QUOTE_STALE", "The current price changed. Review the new total.");
      }
    }
    // Both Garage and Book Again must still fit the provider's schedule after
    // obtaining the shared lock. An availability response never holds a slot.
    if (quote.fulfillmentMode === "scheduled" && (quote.rebooking || quote.savedAddressId != null)) {
      if (quote.timeSlotId == null) throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "Choose a published window.");
      const [slot] = await rebookWindows(tx, zip, scheduledMinutes, quote.vehicleId, quote.timeSlotId);
      if (!slot || slot.date !== quote.date || slot.startTime !== quote.time ||
          (quote.rebooking && slot.endTime !== quote.rebooking.windowEndTime)) {
        throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "That window is no longer available. Choose another time.");
      }
      const [duplicate] = await tx.select({ id: bookings.id }).from(bookings).where(and(
        eq(bookings.userId, userId), eq(bookings.vehicleId, quote.vehicleId), eq(bookings.timeSlotId, quote.timeSlotId),
        sql`${bookings.status} in ('pending','awaiting_payment','payment_pending','scheduled','confirmed','matching','assigned','accepted','on_the_way','arrived','in_progress')`,
        isNull(bookings.slotReservationReleasedAt),
        sql`(${bookings.isPaid} or ${bookings.paymentExpiresAt}::timestamptz > now() or (left(${bookings.stripeSessionId}, 3) = 'pi_' and ${bookings.slotReservationReleasedAt} is null))`,
      )).limit(1);
      if (duplicate) throw new NativeContractError(409, "DUPLICATE_APPOINTMENT", "This vehicle already has a booking for this window.");
    }
    let slotReservedAt: string | null = null;
    const [vehicle] = await tx.select().from(vehicles).where(eq(vehicles.id, quote.vehicleId)).limit(1);
    if (!vehicle || vehicle.userId !== userId) throw new NativeContractError(403, "VEHICLE_ACCESS_DENIED", "Vehicle does not belong to this account.");
    if (quote.vehicleSummary && quote.vehicleSummary !== vehicleSummary(vehicle)) {
      throw new NativeContractError(409, "QUOTE_STALE", "Your vehicle changed. Review a new quote.");
    }

    if (quote.fulfillmentMode === "scheduled") {
      if (quote.timeSlotId == null) throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "The scheduled quote has no time slot.");
      // Scheduled capacity remains atomic. PostgreSQL rechecks the conditions
      // after a competing transaction releases the row lock.
      const [slot] = await tx.update(timeSlots).set({
        currentBookings: sql`${timeSlots.currentBookings} + 1`,
      }).where(and(
        eq(timeSlots.id, quote.timeSlotId),
        eq(timeSlots.date, quote.date), eq(timeSlots.startTime, quote.time),
        quote.rebooking || quote.savedAddressId != null ? scheduledStartIsFuture : undefined,
        quote.rebooking ? eq(timeSlots.endTime, quote.rebooking.windowEndTime!) : undefined,
        eq(timeSlots.isPublished, true),
        eq(timeSlots.isAvailable, true),
        lt(timeSlots.currentBookings, timeSlots.maxBookings),
        quote.rebooking || quote.savedAddressId != null ? undefined : scheduledProviderCapacity(zip,
          scheduledMinutes, quote.vehicleId, "standard"),
      )).returning();
      if (!slot) throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "The selected time slot is no longer available.");
      slotReservedAt = now.toISOString();
    }
    if (quote.referralDiscountCents > 0) {
      const [claimed] = await tx.update(referrals).set({ discountStatus: "applied" }).where(and(
        eq(referrals.referredUserId, userId), eq(referrals.discountStatus, "available"),
      )).returning();
      if (!claimed) throw new NativeContractError(409, "QUOTE_STALE", "Referral eligibility changed; request a new quote.");
    }
    if (quote.referralCreditAppliedCents > 0) {
      const [debited] = await tx.update(users).set({
        referralCreditBalanceCents: sql`${users.referralCreditBalanceCents} - ${quote.referralCreditAppliedCents}`,
      }).where(and(eq(users.id, userId), gt(users.referralCreditBalanceCents, quote.referralCreditAppliedCents - 1))).returning();
      if (!debited) throw new NativeContractError(409, "QUOTE_STALE", "Referral credit balance changed; request a new quote.");
    }

    const [booking] = await tx.insert(bookings).values({
      vehicleSummary: vehicleSummary(vehicle),
      userId, providerId: null, serviceId: quote.serviceId, timeSlotId: quote.timeSlotId, vehicleId: quote.vehicleId,
      scheduledDurationMinutes: scheduledMinutes,
      bookingRef: bookingReference(), status: "awaiting_payment", priceTier: quote.priceTier,
      timestamp: now.toISOString(), serviceLocation: quote.serviceLocation, serviceLocationType: quote.serviceLocationType,
      serviceLatitude: quote.serviceLatitude, serviceLongitude: quote.serviceLongitude, date: quote.date, time: quote.time,
      addOns: quote.addOns, addOnTotal: Math.round((quote.subtotalCents / 100) - service.price),
      totalPrice: Math.round(quote.totalAmountCents / 100), amount: quote.totalAmountCents,
      referralDiscountCents: quote.referralDiscountCents, referralCreditAppliedCents: quote.referralCreditAppliedCents,
      quoteId: quote.id, bookingIdempotencyKey: idempotencyKey,
      fulfillmentMode: quote.fulfillmentMode,
      slotReservedAt,
      isPaid: false, paymentStatus: "payment_pending", paymentExpiresAt: new Date(now.getTime() + PAYMENT_TTL_MS).toISOString(),
    }).returning();
    await tx.update(bookingQuotes).set({ consumedAt: now.toISOString(), bookingId: booking.id }).where(and(eq(bookingQuotes.id, quote.id), isNull(bookingQuotes.bookingId)));
    if (quote.referralDiscountCents > 0) {
      await tx.update(referrals).set({ relatedBookingId: booking.id }).where(and(eq(referrals.referredUserId, userId), eq(referrals.discountStatus, "applied"), isNull(referrals.relatedBookingId)));
    }
    return booking;
  });
}

export async function refundReferralCreditsForFailedPayment(bookingId: number, paymentStatus: "payment_failed" | "payment_cancelled" | "payment_expired", expectedIntent?: string | null) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking || booking.isPaid || booking.status === "cancelled"
        || ["payment_cancelled", "payment_expired", "payment_failed"].includes(booking.paymentStatus ?? "")) return booking;
    // A status read can race the first attachment. Only release the reservation
    // for the same intent (or absence of one) that was actually reconciled.
    if (expectedIntent !== undefined && booking.stripeSessionId !== expectedIntent) return booking;
    const now = new Date().toISOString();
    if (booking.timeSlotId != null && booking.slotReservedAt && !booking.slotReservationReleasedAt) {
      await tx.update(timeSlots).set({
        currentBookings: sql`greatest(${timeSlots.currentBookings} - 1, 0)`,
      }).where(eq(timeSlots.id, booking.timeSlotId));
    }
    if (booking.referralCreditAppliedCents > 0 && !booking.referralCreditRefundedAt) {
      await tx.update(users).set({ referralCreditBalanceCents: sql`${users.referralCreditBalanceCents} + ${booking.referralCreditAppliedCents}` }).where(eq(users.id, booking.userId));
    }
    await tx.update(referrals).set({ discountStatus: "available", relatedBookingId: null }).where(and(
      eq(referrals.relatedBookingId, booking.id),
      eq(referrals.discountStatus, "applied"),
    ));
    const [updated] = await tx.update(bookings).set({
      paymentStatus,
      ...(paymentStatus === "payment_cancelled" ? {status: "cancelled", currentStage: "cancelled"} : {}),
      referralCreditRefundedAt: booking.referralCreditAppliedCents > 0 ? booking.referralCreditRefundedAt ?? now : booking.referralCreditRefundedAt,
      slotReservationReleasedAt: booking.slotReservedAt && !booking.slotReservationReleasedAt ? now : booking.slotReservationReleasedAt,
    }).where(eq(bookings.id, bookingId)).returning();
    return updated;
  });
}

// Enter through the same Stripe reconciliation used by customer status polling.
// An abandoned checkout releases its capacity only once its intent is safe to close.
export async function reconcileExpiredNativeCheckouts(afterId = 0) {
  const pending = await db.select({ id: bookings.id, userId: bookings.userId }).from(bookings)
    .innerJoin(bookingQuotes, eq(bookings.quoteId, bookingQuotes.id)).where(and(
      eq(bookings.isPaid, false), eq(bookings.status, "awaiting_payment"),
      sql`${bookings.paymentStatus} in ('pending', 'payment_pending')`,
      isNull(bookings.slotReservationReleasedAt), gt(bookings.id, afterId),
      lt(bookings.paymentExpiresAt, new Date().toISOString()),
    )).orderBy(asc(bookings.id)).limit(20);
  for (const row of pending) await nativePaymentStatus(row.userId, row.id);
  return pending.length === 20 ? pending[pending.length - 1].id : 0;
}

type PaymentResolution = "confirmed" | "retryable" | "requires_action" | "still_verifying" | "closed";

export function paymentReview(booking: Booking, resolution: PaymentResolution = "still_verifying") {
  const closed = booking.status === "cancelled" || !!booking.slotReservationReleasedAt ||
    ["payment_cancelled", "payment_failed", "payment_expired", "canceled", "cancelled", "failed", "expired"].includes(booking.paymentStatus ?? "");
  const state = closed ? "closed" : booking.isPaid ? "confirmed" : resolution;
  return {
    booking,
    status: {
      bookingId: booking.id, bookingStatus: booking.status, paymentStatus: booking.paymentStatus,
      isPaid: booking.isPaid, reconciliationStatus: state, currency: "usd",
      amountCents: booking.amount ?? Math.round((booking.totalPrice ?? 0) * 100),
      paymentExpiresAt: booking.paymentExpiresAt, stagingPublishableKey: stagingStripePublishableKey(),
    },
  };
}

// The same decision is used for status checks, opening a sheet, expiry and
// explicit abandonment. A failed Stripe read never grants permission to retry.
export async function reviewNativePayment(userId: number, bookingId: number, abandon = false) {
  const [booking] = await db.select().from(bookings).where(and(eq(bookings.id, bookingId), eq(bookings.userId, userId))).limit(1);
  if (!booking) throw new NativeContractError(404, "BOOKING_NOT_FOUND", "Booking not found.");
  const unresolved = paymentReview(booking);
  if (unresolved.status.reconciliationStatus !== "still_verifying") return unresolved;
  if (!booking.quoteId || booking.status !== "awaiting_payment" || booking.providerId != null) return unresolved;
  if (booking.amount == null || !Number.isSafeInteger(booking.amount) || booking.amount < 0 ||
      !["pending", "payment_pending"].includes(booking.paymentStatus ?? "")) return unresolved;
  const expiresAt = Date.parse(booking.paymentExpiresAt ?? "");
  if (!Number.isFinite(expiresAt)) return unresolved;
  const expired = expiresAt <= Date.now();
  const intentId = booking.stripeSessionId;
  const close = async (reason: "payment_cancelled" | "payment_expired") => {
    // If another request attached an intent or won payment in the meantime,
    // keep the hold and return the winner's actual state.
    const result = await refundReferralCreditsForFailedPayment(booking.id, reason, intentId);
    return result ? paymentReview(result) : unresolved;
  };
  if (!intentId) {
    if (booking.paymentId || booking.paymentIntentIdempotencyKey || booking.paymentUrl) return unresolved;
    if (expired || abandon) return close(expired ? "payment_expired" : "payment_cancelled");
    return paymentReview(booking, "retryable");
  }
  if (!intentId.startsWith("pi_")) return unresolved;
  try {
    const { cancelExpiredNativeIntent, nativePaymentIntentDisposition, retrievePaymentSheetIntent, validateNativePaymentIntent } = await import("./payment-service");
    const intent = await retrievePaymentSheetIntent(intentId);
    const [owner] = await db.select({ stripeCustomerId: users.stripeCustomerId }).from(users).where(eq(users.id, userId)).limit(1);
    if (!owner) return unresolved;
    const expected = { paymentIntentId: intentId, bookingId, amountCents: unresolved.status.amountCents,
      currency: "usd", customerId: owner.stripeCustomerId ?? null };
    if (!validateNativePaymentIntent(intent, expected).valid) return unresolved;
    switch (nativePaymentIntentDisposition(intent)) {
      case "paid": {
        const paid = await markNativeBookingPaid(bookingId, intent.id);
        return paid ? paymentReview(paid.booking) : unresolved;
      }
      case "closed":
        return close("payment_cancelled");
      case "unavailable":
        return unresolved;
      case "reusable":
        if (!expired && !abandon) {
          return paymentReview(booking, intent.status === "requires_action" ? "requires_action" : "retryable");
        }
        const cancelled = await cancelExpiredNativeIntent(intentId);
        if (cancelled.status !== "canceled" || !validateNativePaymentIntent(cancelled, expected).valid) return unresolved;
        return close(expired ? "payment_expired" : "payment_cancelled");
    }
  } catch {
    // A cancellation race can mean that payment just succeeded. Reconcile
    // on the next check without releasing capacity or creating a second intent.
    console.warn("[Stripe] Payment needs another status check", { bookingId });
    return unresolved;
  }
}

export async function nativePaymentStatus(userId: number, bookingId: number) {
  return (await reviewNativePayment(userId, bookingId)).booking;
}

export async function attachNativePaymentIntent(bookingId: number, idempotencyKey: string, paymentIntentId: string) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    const [existing] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1).for("update");
    if (!existing) throw new NativeContractError(404, "BOOKING_NOT_FOUND", "Booking not found.");
    assertBookingPaymentOpen(existing);
    if (!existing.stripeSessionId && existing.paymentExpiresAt && Date.parse(existing.paymentExpiresAt) <= Date.now()) {
      throw new NativeContractError(410, "PAYMENT_ATTEMPT_CLOSED", "The payment window expired. Please request a new quote.");
    }
    if (existing.stripeSessionId && existing.stripeSessionId !== paymentIntentId) {
      throw new NativeContractError(409, "PAYMENT_STILL_VERIFYING", "An existing payment is still being verified.");
    }
    if (existing.isPaid) throw new NativeContractError(409, "BOOKING_ALREADY_PAID", "Booking is already paid.");
    const [booking] = await tx.update(bookings).set({
      stripeSessionId: paymentIntentId,
      paymentId: paymentIntentId,
      paymentIntentIdempotencyKey: idempotencyKey,
      paymentStatus: "payment_pending",
    }).where(eq(bookings.id, bookingId)).returning();
    return booking;
  });
}

export async function markNativeBookingPaid(bookingId: number, intentId: string, paymentMethod?: string | null) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) return undefined;
    assertBookingPaymentOpen(booking);
    if (!booking.isPaid && booking.slotReservationReleasedAt) {
      throw new NativeContractError(409, "SLOT_RESERVATION_RELEASED", "Payment cannot be confirmed after slot capacity was released.");
    }
    if (booking.quoteId && booking.stripeSessionId && booking.stripeSessionId !== intentId) {
      throw new NativeContractError(409, "PAYMENT_INTENT_MISMATCH", "This payment does not match the booking.");
    }
    const newlyPaid = !booking.isPaid;
    const [updated] = await tx.update(bookings).set({
      isPaid: true,
      paymentStatus: "completed",
      paymentDate: booking.paymentDate || new Date().toISOString(),
      stripeSessionId: intentId,
      status: newlyPaid ? "confirmed" : booking.status,
      ...(paymentMethod ? { paymentMethod } : {}),
    }).where(eq(bookings.id, bookingId)).returning();
    if (newlyPaid) {
      await tx.insert(notificationEvents).values(paidBookingOutboxRows(updated, intentId))
        .onConflictDoNothing({ target: notificationEvents.idempotencyKey });
    }
    return { booking: updated, newlyPaid };
  });
}

export async function confirmZeroAmountBooking(bookingId: number) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    const [existing] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!existing) return undefined;
    assertBookingPaymentOpen(existing);
    if (!existing.isPaid && existing.slotReservationReleasedAt) throw new NativeContractError(409, "SLOT_RESERVATION_RELEASED", "Payment cannot be confirmed after slot capacity was released.");
    if (existing.isPaid) return existing;
    if (existing.amount !== 0 || !existing.quoteId || existing.stripeSessionId || existing.status !== "awaiting_payment") {
      throw new NativeContractError(409, "PAYMENT_REQUIRED", "A zero balance is required for this confirmation.");
    }
    if (existing.paymentExpiresAt && Date.parse(existing.paymentExpiresAt) <= Date.now()) {
      throw new NativeContractError(410, "PAYMENT_ATTEMPT_CLOSED", "The checkout window expired.");
    }
    const [booking] = await tx.update(bookings).set({
      isPaid: true,
      paymentStatus: "paid",
      paymentDate: new Date().toISOString(),
      status: "confirmed",
    }).where(and(eq(bookings.id, bookingId), eq(bookings.isPaid, false))).returning();
    if (booking) {
      await tx.insert(notificationEvents).values(paidBookingOutboxRows(booking, "zero_amount"))
        .onConflictDoNothing({ target: notificationEvents.idempotencyKey });
    }
    return booking;
  });
}

/** Redeems one free-wash credit and records payment completion atomically. */
export async function redeemFreeWashCreditBooking(bookingId: number, userId: number) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) throw new NativeContractError(404, "BOOKING_NOT_FOUND", "Booking not found.");
    if (booking.userId !== userId) throw new NativeContractError(403, "BOOKING_ACCESS_DENIED", "Booking does not belong to this account.");
    assertBookingPaymentOpen(booking);
    if (booking.isPaid) return { booking, newlyPaid: false };
    const [credit] = await tx.update(users).set({
      freeWashCredits: sql`${users.freeWashCredits} - 1`,
    }).where(and(eq(users.id, userId), gt(users.freeWashCredits, 0))).returning({ id: users.id });
    if (!credit) throw new NativeContractError(400, "NO_FREE_WASH_CREDITS", "No free wash credits available.");
    const now = new Date().toISOString();
    const [updated] = await tx.update(bookings).set({
      isPaid: true,
      paymentStatus: "completed",
      paymentDate: now,
      paymentMethod: "free_credit",
      status: "confirmed",
    }).where(and(eq(bookings.id, bookingId), eq(bookings.isPaid, false))).returning();
    if (!updated) return { booking, newlyPaid: false };
    await tx.insert(notificationEvents).values(paidBookingOutboxRows(updated, "free_wash_credit"))
      .onConflictDoNothing({ target: notificationEvents.idempotencyKey });
    return { booking: updated, newlyPaid: true };
  });
}
