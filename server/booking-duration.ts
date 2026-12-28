import { eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { bookings, services } from "@shared/schema";
import { db } from "./db";

type DurationColumns = Record<"scheduledDurationMinutes" | "serviceDuration" | "endTime" | "status" | "addOns" | "timeAdjustments", SQLWrapper>;

// service_duration historically held a planned value on some open legacy jobs,
// then measured elapsed time on completion. Keep elapsed time out of estimates.
export function plannedBaseMinutes(b: DurationColumns, catalogMinutes: SQLWrapper) {
  return sql<number | null>`coalesce(${b.scheduledDurationMinutes},
    case when ${b.endTime} is null and ${b.status} <> 'completed' and ${b.serviceDuration} > 0 then ${b.serviceDuration} end,
    ${catalogMinutes} + coalesce((select sum((a->>'durationMinutes')::int)::int from json_array_elements(
      case when json_typeof(${b.addOns}) = 'array' then ${b.addOns} else '[]'::json end) a
      where a->>'durationMinutes' ~ '^[0-9]{1,4}$'), 0))`;
}

export function plannedBookingMinutes(b: DurationColumns, catalogMinutes: SQLWrapper) {
  return sql<number | null>`(${plannedBaseMinutes(b, catalogMinutes)} + coalesce((
    select sum((a->>'minutes')::int)::int from json_array_elements(
      case when json_typeof(${b.timeAdjustments}) = 'array' then ${b.timeAdjustments} else '[]'::json end) a
    where a->>'selected' = 'true' and a->>'minutes' ~ '^[0-9]{1,4}$'), 0))`;
}

export async function bookingDurations(ids: number[], includeAdjustments = true) {
  if (!ids.length) return new Map<number, number | null>();
  const minutes = includeAdjustments ? plannedBookingMinutes : plannedBaseMinutes;
  const rows = await db.select({id: bookings.id, minutes: minutes(bookings, services.duration)})
    .from(bookings).leftJoin(services, eq(services.id, bookings.serviceId)).where(inArray(bookings.id, ids));
  return new Map(rows.map(row => [row.id, row.minutes]));
}
