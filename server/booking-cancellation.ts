import { and, eq, sql } from "drizzle-orm";
import { bookings, notificationEvents, referrals, timeSlots, users, type Booking } from "@shared/schema";
import { db } from "./db";
import { scheduledCapacityLock } from "./rebooking";
import { NativeContractError } from "./native-contract-error";

export function assertBookingPaymentOpen(booking: Booking): void {
  if (!booking.isPaid && (booking.status === "cancelled" || booking.paymentStatus === "payment_cancelled")) {
    throw new NativeContractError(409, "BOOKING_CANCELLED", "This booking has been cancelled; request a new quote.");
  }
  if (!booking.isPaid && ["payment_expired", "payment_failed"].includes(booking.paymentStatus ?? "")) {
    throw new NativeContractError(410, "PAYMENT_ATTEMPT_CLOSED", "The payment attempt is closed.");
  }
  if (!booking.isPaid && booking.slotReservationReleasedAt) {
    throw new NativeContractError(409, "SLOT_RESERVATION_RELEASED", "Payment cannot be confirmed after slot capacity was released.");
  }
}

type CancellationActor = { customerId: number } | { admin: true } | { repairCancelled: true };

export async function cancelBooking(bookingId: number, actor: CancellationActor) {
  return db.transaction(async tx => {
    // Payment finalization takes the first lock; both scheduled booking paths take the second.
    await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
    await tx.execute(scheduledCapacityLock);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for("update");
    if (!booking) throw new NativeContractError(404, "BOOKING_NOT_FOUND", "Booking not found.");
    if ("customerId" in actor && booking.userId !== actor.customerId) {
      throw new NativeContractError(403, "BOOKING_ACCESS_DENIED", "Booking does not belong to this account.");
    }
    const newlyCancelled = booking.status !== "cancelled";
    if ("repairCancelled" in actor && (newlyCancelled || !booking.isPaid || !booking.slotReservedAt)) {
      return {booking, newlyCancelled: false};
    }
    const unpaidCheckout = !booking.isPaid && booking.status === "awaiting_payment";
    if (unpaidCheckout && (!booking.quoteId || booking.providerId != null)) {
      throw new NativeContractError(409, "BOOKING_NOT_CANCELLABLE", "Booking cannot be cancelled in its current state.");
    }
    if (newlyCancelled && !booking.isPaid && (booking.paymentId || booking.stripeSessionId || booking.paymentUrl ||
      booking.paymentIntentIdempotencyKey || !["pending","payment_pending","payment_failed","payment_expired","payment_cancelled"].includes(booking.paymentStatus ?? "pending"))) {
      throw new NativeContractError(409, "PAYMENT_RECONCILIATION_REQUIRED", "An existing payment attempt must be resolved before cancelling. Please contact support.");
    }
    if ("customerId" in actor && newlyCancelled && !unpaidCheckout) {
      if (!["pending", "confirmed"].includes(booking.status)) {
        throw new NativeContractError(409, "BOOKING_NOT_CANCELLABLE", "Booking cannot be cancelled in its current state.");
      }
      if (booking.timeSlotId != null) {
        const [tooLate] = await tx.select({ id: timeSlots.id }).from(timeSlots).where(and(eq(timeSlots.id, booking.timeSlotId),
          sql`((${timeSlots.date} || ' ' || ${timeSlots.startTime})::timestamp at time zone 'America/Phoenix') < statement_timestamp() + interval '2 hours'`));
        if (tooLate) throw new NativeContractError(422, "CANCELLATION_CUTOFF", "Cancellations within 2 hours of your appointment cannot be processed here. Please contact support at support@autodapr.com.");
      }
    }
    const now = new Date().toISOString();
    let releasedAt = booking.slotReservationReleasedAt;
    if (booking.timeSlotId != null && !releasedAt && (booking.slotReservedAt || (!booking.quoteId && newlyCancelled))) {
      // Older non-quote bookings have no reservation marker. For those and for
      // historical cancellations, never take capacity accounted for by another booking.
      const protectOtherHolds = !booking.slotReservedAt || !newlyCancelled;
      await tx.update(timeSlots).set({ currentBookings: sql`${timeSlots.currentBookings} - 1` }).where(and(
        eq(timeSlots.id, booking.timeSlotId), sql`${timeSlots.currentBookings} > 0`,
        protectOtherHolds ? sql`${timeSlots.currentBookings} > (select count(*) from bookings b where b.time_slot_id = ${booking.timeSlotId}
          and b.id <> ${bookingId} and b.slot_reservation_released_at is null and b.status <> 'cancelled')` : undefined));
      releasedAt = now;
    }
    if (!newlyCancelled && releasedAt === booking.slotReservationReleasedAt) return { booking, newlyCancelled };
    let refundedAt = booking.referralCreditRefundedAt;
    if (unpaidCheckout) {
      if (booking.referralCreditAppliedCents > 0 && !refundedAt) {
        await tx.update(users).set({referralCreditBalanceCents: sql`${users.referralCreditBalanceCents} + ${booking.referralCreditAppliedCents}`}).where(eq(users.id, booking.userId));
        refundedAt = now;
      }
      await tx.update(referrals).set({discountStatus: "available", relatedBookingId: null}).where(and(eq(referrals.relatedBookingId, bookingId), eq(referrals.discountStatus, "applied")));
    }
    const [cancelled] = await tx.update(bookings).set({
      status: "cancelled", currentStage: "cancelled", slotReservationReleasedAt: releasedAt,
      ...(unpaidCheckout ? {paymentStatus: "payment_cancelled", referralCreditRefundedAt: refundedAt} : {}),
    }).where(eq(bookings.id, bookingId)).returning();
    if (newlyCancelled && booking.providerId) {
      await tx.insert(notificationEvents).values({
        eventType: "provider.job_cancelled", bookingId, userId: booking.userId, providerId: booking.providerId,
        recipient: `provider:${booking.providerId}`, channel: "push", provider: "firebase", notificationType: "provider_job_cancelled",
        status: "pending", idempotencyKey: `booking:${bookingId}:provider:${booking.providerId}:cancelled`,
        metadata: {event: "provider.job_cancelled", bookingId: String(bookingId)},
      }).onConflictDoNothing({target: notificationEvents.idempotencyKey});
    }
    return { booking: cancelled, newlyCancelled };
  });
}
