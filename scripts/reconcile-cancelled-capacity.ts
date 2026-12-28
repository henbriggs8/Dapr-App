// Stage-only maintenance for bookings cancelled before atomic slot release existed.
import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { bookings } from "../shared/schema";
import { db, pool } from "../server/db";
import { cancelBooking } from "../server/booking-cancellation";
import { assertStagingConfiguration } from "../server/runtime-policy";

assertStagingConfiguration();
const args = process.argv.slice(2);
if (process.env.APP_ENV !== "staging" || args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
  throw new Error("Use a verified staging environment with no argument for preview or --apply for repair.");
}
const apply = args.includes("--apply");
try {
  const [{ database }] = (await pool.query<{ database: string }>("select current_database() as database")).rows;
  if (database !== "dapr_staging") throw new Error("Expected dapr_staging");
  const cancelled = and(eq(bookings.status, "cancelled"), eq(bookings.isPaid, true),
    isNotNull(bookings.timeSlotId), isNull(bookings.slotReservationReleasedAt));
  const [legacy] = await db.select({count: sql<number>`count(*)::int`}).from(bookings)
    .where(and(cancelled, isNull(bookings.slotReservedAt)));
  let cursor = 0, examined = 0;
  for (;;) {
    const batch = await db.select({id: bookings.id}).from(bookings)
      .where(and(cancelled, isNotNull(bookings.slotReservedAt), gt(bookings.id, cursor)))
      .orderBy(asc(bookings.id)).limit(100);
    if (!batch.length) break;
    for (const row of batch) {
      cursor = row.id;
      if (apply) await cancelBooking(row.id, {repairCancelled: true});
      examined++;
    }
  }
  console.log(JSON.stringify({mode: apply ? "apply" : "preview", markedReservationsExamined: examined,
    unmarkedHistoricalRowsForReview: legacy.count}));
} finally {
  await pool.end();
}
