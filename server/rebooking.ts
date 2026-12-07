import { requireServiceAddress } from "./customer-service-area";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { ADD_ONS, ADD_ONS_BY_ID } from "@shared/add-ons";
import { bookings, savedAddresses, services, timeSlots, vehicles, type Booking } from "@shared/schema";
import { db } from "./db";
import { NativeContractError } from "./native-contract-error";
import { requireBookableService } from "./service-catalog";

const positiveId = z.number().int().positive();
export const rebookingContextSchema = z.object({
  sourceBookingId: positiveId,
  addressId: positiveId,
  source: z.enum(["home", "history"]),
}).strict();

export type RebookingContext = z.infer<typeof rebookingContextSchema>;
export const rebookingOptionsSchema = rebookingContextSchema.omit({ source: true }).extend({
  serviceId: positiveId,
  vehicleId: positiveId,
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

export function scheduledProviderCapacity(
  zip: string | undefined, duration: number, vehicleId: number | null, checkout: "repeat" | "standard",
) {
  // Standard checkout keeps its published-slot policy whenever no repeat booking
  // is using the overlapping supply. The ordinary per-slot limit always applies.
  const noRepeat = checkout === "standard" ? sql`count(q.rebooking) = 0 or` : sql``;
  const coveringPros = sql`(
    select distinct u.id from users u
    join provider_application_setup s on s.user_id = u.id
    join provider_applications a on a.id = s.application_id and a.user_id = u.id
    where u.is_provider and u.current_status is distinct from 'inactive'
      and a.application_status = 'active_provider' and s.service_area_confirmed_at is not null
      and (case when extract(isodow from ${timeSlots.date}::date) in (6, 7)
        then a.available_weekends else a.available_weekdays end)
      and ${zip ?? ""} = any(s.service_area_zip_codes)
      and a.id = (select max(latest.id) from provider_applications latest where latest.user_id = u.id)
  )`;
  // Unassigned scheduled work draws from the shared pool. Counting it
  // conservatively prevents offering the same provider in overlapping windows.
  return sql`(
    select ${noRepeat} (count(*) filter (where b.vehicle_id = ${vehicleId}) = 0
      and count(*) filter (where b.provider_id is null or b.provider_id in ${coveringPros})
          < (select count(*) from ${coveringPros} as coverage))
    from bookings b left join time_slots t on t.id = b.time_slot_id
    left join booking_quotes q on q.id = b.quote_id
    join services bs on bs.id = b.service_id
    cross join lateral (select case when t.id is not null
      then ((t.date || ' ' || t.start_time)::timestamp at time zone 'America/Phoenix')
      else statement_timestamp() end as begins) bt
    where b.status in ('pending','awaiting_payment','payment_pending','scheduled','matching','confirmed','assigned','accepted','on_the_way','arrived','in_progress')
      and (b.is_paid or b.payment_expires_at::timestamptz > statement_timestamp()
        or (left(b.stripe_session_id, 3) = 'pi_' and b.slot_reservation_released_at is null)
        or (b.quote_id is null and t.id is not null and b.status = 'pending'
          and b.payment_status = 'pending' and b.slot_reservation_released_at is null))
      and bt.begins < ${scheduledStart} + make_interval(mins => ${duration}::int)
      and greatest(bt.begins + make_interval(mins => bs.duration + coalesce((
        select sum((extra->>'durationMinutes')::int)::int from json_array_elements(
          case when json_typeof(b.add_ons) = 'array' then b.add_ons else '[]'::json end
        ) extra where extra->>'durationMinutes' ~ '^[0-9]{1,3}$'
      ),0)), case when b.estimated_completion_time ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        then b.estimated_completion_time::timestamptz end) > ${scheduledStart}
  )`;
}

export async function rebookWindows(reader: Reader, zip: string, duration: number, vehicleId: number, slotId?: number) {
  return reader.select().from(timeSlots).where(and(
    slotId === undefined ? undefined : eq(timeSlots.id, slotId),
    eq(timeSlots.isPublished, true), eq(timeSlots.isAvailable, true),
    lt(timeSlots.currentBookings, timeSlots.maxBookings), gt(scheduledStart, sql`statement_timestamp()`),
    scheduledProviderCapacity(zip, duration, vehicleId, "repeat"),
  )).orderBy(asc(timeSlots.date), asc(timeSlots.startTime), asc(timeSlots.id)).limit(slotId === undefined ? 100 : 1);
}

export async function getRebookingOptions(userId: number, raw: unknown) {
  const input = rebookingOptionsSchema.parse(raw);
  const { zip, duration } = await requireRebookSelection(db, userId, input);
  const slots = await rebookWindows(db, zip, duration, input.vehicleId);
  const stagingKey = process.env.VITE_STRIPE_PUBLISHABLE_KEY;
  return { slots, addOns: ADD_ONS, stagingPublishableKey: process.env.APP_ENV === "staging"
    && process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") && stagingKey?.startsWith("pk_test_") ? stagingKey : null };
}

export const rebookingEventSchema = z.object({
  event: z.enum(["rebook_card_viewed", "rebook_tapped", "rebook_checkout_viewed", "rebook_time_changed",
    "rebook_completed", "rebook_abandoned", "rebook_failed"]),
  source: z.enum(["home", "history"]),
  attempt: z.string().uuid(),
  elapsedMs: z.number().int().min(0).max(604800000),
}).strict();
