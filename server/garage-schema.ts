import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

// The manifest identifies the original staging baseline. Subsequent migrations are checked by shape.
export async function stagingBaselineDigest() {
  const sql = await Promise.all(["0000_staging_baseline.sql", "0001_runtime_invariants.sql"].map(name =>
    readFile(new URL(`../staging/migrations/${name}`, import.meta.url), "utf8")));
  return createHash("sha256").update(sql.join("\n")).digest("hex");
}

// Used by the pre-deploy check and /health/ready. Do not advertise Garage against a partial upgrade.
export const garageColumnsReady = `NOT EXISTS (
  SELECT * FROM (VALUES
    ('booking_quotes', 'rebooking', 'jsonb'),
    ('booking_quotes', 'scheduled_duration_minutes', 'integer'),
    ('bookings', 'scheduled_duration_minutes', 'integer'),
    ('vehicles', 'body_style', 'text'),
    ('saved_addresses', 'latitude', 'double precision'),
    ('saved_addresses', 'longitude', 'double precision'),
    ('bookings', 'vehicle_summary', 'text'),
    ('booking_quotes', 'vehicle_summary', 'text'),
    ('booking_quotes', 'saved_address_id', 'integer')
  ) AS required(tbl, col, typ)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = required.tbl AND column_name = required.col
      AND data_type = required.typ AND is_nullable = 'YES'
  )
)`;
