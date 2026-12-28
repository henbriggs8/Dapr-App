import { coveringProviderIDs } from "./provider-coverage";
import { requireServiceAddress } from "./customer-service-area";
import { alias } from "drizzle-orm/pg-core";
import { plannedBookingMinutes } from "./booking-duration";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { ADD_ONS, ADD_ONS_BY_ID } from "@shared/add-ons";
import { bookingQuotes, bookings, savedAddresses, services, timeSlots, vehicles, type Booking } from "@shared/schema";
import { db } from "./db";
import { NativeContractError } from "./native-contract-error";
import { stagingStripePublishableKey } from "./runtime-policy";
import { requireBookableService } from "./service-catalog";

const positiveId = z.number().int().positive();
export const rebookingContextSchema = z.object({
  sourceBookingId: positiveId,
  addressId: positiveId,
  source: z.enum(["home", "history"]),
  attemptId: z.string().uuid().optional(),
  startedAtMs: z.number().int().nonnegative().optional(),
}).strict();

export type RebookingContext = z.infer<typeof rebookingContextSchema>;
export const rebookingOptionsSchema = rebookingContextSchema.omit({ source: true, attemptId: true, startedAtMs: true }).extend({
  serviceId: positiveId,
  vehicleId: positiveId,
  selectedSlotId: positiveId.optional(),
  addOnIds: z.array(z.string()).max(ADD_ONS.length).default([]),
});
type Selection = z.infer<typeof rebookingOptionsSchema>;
type Reader = Pick<typeof db, "select">;

const normalize = (s: string | null) => (s ?? "").trim().toLowerCase().replace(/[ -]/g, "_");
export function eligibleRebookSource(booking: Pick<Booking, "status" | "paymentStatus" | "isPaid">) {
  if (booking.isPaid === false || !["completed", "complete", "done", "finished"].includes(normalize(booking.status))) return false;
  const payment = normalize(booking.paymentStatus);
  return payment ? ["completed", "paid", "succeeded"].includes(payment) : true;
}

export function serviceZip(address: string) {
  // Native saved addresses are formatted as street, city, state and optional ZIP.
  // An isolated five-digit street number is not a service-area match.
  return address.trim().match(/^(?=[^,]*\d)[^,]+,\s*[^,]+,\s*(?:AZ|Arizona)\s+(\d{5})(?:-\d{4})?(?:,?\s+(?:US|USA|United States))?$/i)?.[1];
}

export async function requireRebookSelection(reader: Reader, userId: number, input: Selection) {
  const [source] = await reader.select({ status: bookings.status, paymentStatus: bookings.paymentStatus, isPaid: bookings.isPaid })
    .from(bookings).where(and(eq(bookings.id, input.sourceBookingId), eq(bookings.userId, userId))).limit(1);
  if (!source || !eligibleRebookSource(source)) {
    throw new NativeContractError(409, "REBOOK_SOURCE_UNAVAILABLE", "This appointment is no longer eligible to book again.");
  }
  return requireScheduledSelection(reader, userId, input);
}

async function requireScheduledSelection(reader: Reader, userId: number, input: Omit<Selection, "sourceBookingId">) {
  const [vehicle] = await reader.select({ id: vehicles.id }).from(vehicles)
    .where(and(eq(vehicles.id, input.vehicleId), eq(vehicles.userId, userId))).limit(1);
  if (!vehicle) throw new NativeContractError(409, "VEHICLE_UNAVAILABLE", "Choose a vehicle currently saved in your garage.");
  const catalog = await reader.select().from(services).orderBy(asc(services.id));
  const service = catalog.find(row => row.id === input.serviceId);
  requireBookableService(service, catalog);
  if (input.addOnIds.some(id => !Object.hasOwn(ADD_ONS_BY_ID, id))) {
    throw new NativeContractError(409, "INVALID_ADD_ON", "A selected extra is no longer offered.");
  }
  const [address] = await reader.select().from(savedAddresses)
    .where(and(eq(savedAddresses.id, input.addressId), eq(savedAddresses.userId, userId))).limit(1);
  if (!address) throw new NativeContractError(409, "ADDRESS_UNVERIFIED", "Choose a saved Gilbert service address.");
  const zip = requireServiceAddress(address.address);
  return { address, zip, service, duration: service.duration + [...new Set(input.addOnIds)].reduce((sum, id) => sum + ADD_ONS_BY_ID[id].durationMinutes, 0) };
}

// All scheduled writers take this lock before reading overlapping bookings. A slot
// row lock alone cannot serialize two different windows served by the same pro.
export const scheduledCapacityLock = sql`select pg_advisory_xact_lock(61427, 1)`;
const scheduledStart = sql`((${timeSlots.date} || ' ' || ${timeSlots.startTime})::timestamp at time zone 'America/Phoenix')`;

export const scheduledStartIsFuture = gt(scheduledStart, sql`statement_timestamp()`);

export function scheduledProviderCapacity(
  zip: string | undefined, duration: number, vehicleId: number | null, checkout: "repeat" | "standard",
) {
  // Classic checkout still uses published inventory unless it competes with
  // a Garage or repeat visit that has already claimed the shared supply.
  const noProtectedVisit = checkout === "standard"
    ? sql`(count(q.rebooking) = 0 and count(q.saved_address_id) = 0) or` : sql``;
  const coveringPros = coveringProviderIDs(zip ?? "", timeSlots.date);
  // Unassigned scheduled work draws from the shared pool. Counting it
  // conservatively prevents offering the same provider in overlapping windows.
  return sql`(
    select ${noProtectedVisit} (count(*) filter (where b.vehicle_id = ${vehicleId}) = 0
      and count(*) filter (where b.provider_id is null or b.provider_id in ${coveringPros})
          < (select count(*) from ${coveringPros} as coverage))
    from bookings b left join time_slots t on t.id = b.time_slot_id
    left join booking_quotes q on q.id = b.quote_id
    join services bs on bs.id = b.service_id
    cross join lateral (select case when t.id is not null
      then ((t.date || ' ' || t.start_time)::timestamp at time zone 'America/Phoenix')
      else statement_timestamp() end as begins) bt
    where b.status in ('pending','awaiting_payment','payment_pending','scheduled','matching','confirmed','assigned','accepted','on_the_way','arrived','in_progress')
      -- An unassigned ASAP request never reserves a window. An assigned pro
      -- who is already working still cannot serve another overlapping visit.
      and (t.id is not null or (b.provider_id is not null and b.status in ('assigned','accepted','on_the_way','arrived','in_progress')))
      and b.slot_reservation_released_at is null
      and (b.is_paid or b.payment_expires_at::timestamptz > statement_timestamp()
        or (left(b.stripe_session_id, 3) = 'pi_' and b.slot_reservation_released_at is null)
        or (b.quote_id is null and t.id is not null and b.status = 'pending'
          and b.payment_status = 'pending' and b.slot_reservation_released_at is null))
      and bt.begins < ${scheduledStart} + make_interval(mins => ${duration}::int)
      and greatest(bt.begins + make_interval(mins => ${plannedBookingMinutes(alias(bookings, "b"), alias(services, "bs").duration)}), case when b.estimated_completion_time ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        then b.estimated_completion_time::timestamptz end) > ${scheduledStart}
  )`;
}

export const garageScheduleSchema = rebookingOptionsSchema.omit({ sourceBookingId: true, selectedSlotId: true })
  .extend({ date: z.iso.date() });

export async function getScheduledAvailability(userId: number, raw: unknown) {
  const input = garageScheduleSchema.parse(raw);
  const { zip, duration } = await requireScheduledSelection(db, userId, input);
  return scheduledWindows(db, zip, duration, input.vehicleId, { date: input.date });
}

export function rebookWindows(reader: Reader, zip: string, duration: number, vehicleId: number, slotId?: number) {
  return scheduledWindows(reader, zip, duration, vehicleId, { slotId });
}

function scheduledWindows(reader: Reader, zip: string, duration: number, vehicleId: number,
  { slotId, date }: { slotId?: number; date?: string }) {
  return reader.select().from(timeSlots).where(and(
    date === undefined ? undefined : eq(timeSlots.date, date),
    slotId === undefined ? undefined : eq(timeSlots.id, slotId),
    eq(timeSlots.isPublished, true), eq(timeSlots.isAvailable, true),
    lt(timeSlots.currentBookings, timeSlots.maxBookings), scheduledStartIsFuture,
    scheduledProviderCapacity(zip, duration, vehicleId, "repeat"),
  )).orderBy(asc(timeSlots.date), asc(timeSlots.startTime), asc(timeSlots.id)).limit(slotId === undefined ? 100 : 1);
}

export async function getRebookingOptions(userId: number, raw: unknown) {
  const input = rebookingOptionsSchema.parse(raw);
  const { zip, duration } = await requireRebookSelection(db, userId, input);
  const slots = await rebookWindows(db, zip, duration, input.vehicleId);
  if (input.selectedSlotId && !slots.some(slot => slot.id === input.selectedSlotId)) {
    slots.push(...await rebookWindows(db, zip, duration, input.vehicleId, input.selectedSlotId));
  }
  return { slots, addOns: ADD_ONS, stagingPublishableKey: stagingStripePublishableKey() };
}

// PaymentSheet may handle a decline and a successful retry without closing.
export async function claimRebookPaymentFailure(userId: number, quoteId: string, attemptId?: string) {
  const [quote] = await db.update(bookingQuotes).set({
    rebooking: sql`jsonb_set(${bookingQuotes.rebooking}, '{failureRecorded}', 'true'::jsonb)`,
  }).where(and(eq(bookingQuotes.id, quoteId), eq(bookingQuotes.userId, userId),
    sql`${bookingQuotes.rebooking}->>'attemptId' is not null`,
    sql`(${bookingQuotes.rebooking}->>'failureRecorded') is distinct from 'true'`,
    attemptId ? sql`${bookingQuotes.rebooking}->>'attemptId' = ${attemptId}` : undefined,
  )).returning({context: bookingQuotes.rebooking, createdAt: bookingQuotes.createdAt});
  if (!quote?.context?.attemptId) return;
  return {event: "rebook_failed", source: quote.context.source, attempt: quote.context.attemptId,
    elapsedMs: Math.min(604800000, Math.max(0, Date.now() - (quote.context.startedAtMs ?? Date.parse(quote.createdAt))))};
}

export const rebookingEventSchema = z.object({
  event: z.enum(["rebook_card_viewed", "rebook_tapped", "rebook_checkout_viewed", "rebook_time_changed",
    "rebook_completed", "rebook_abandoned", "rebook_failed"]),
  source: z.enum(["home", "history"]),
  attempt: z.string().uuid(),
  elapsedMs: z.number().int().min(0).max(604800000),
  quoteId: z.string().uuid().optional(),
}).strict();
