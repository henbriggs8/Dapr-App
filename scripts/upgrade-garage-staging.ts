// Explicit staging pre-deploy only. Never invoked by HTTP startup or by empty-database initialization.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { garageColumnsReady, stagingBaselineDigest } from "../server/garage-schema";
import { assertStagingConfiguration, postgresPoolConfig } from "../server/runtime-policy";

assertStagingConfiguration();
const env = process.env;
if (env.APP_ENV !== "staging" || process.argv[2] !== "--apply-0014-0015") {
  throw new Error("Garage upgrade requires an explicit staging migration request");
}
const database = new URL(env.DATABASE_URL!);
const railway = env.RAILWAY_PROJECT_ID && env.RAILWAY_ENVIRONMENT_NAME === "staging"
  && database.hostname.endsWith(".railway.internal");
const isolatedTest = !env.RAILWAY_PROJECT_ID && env.TEST_DATABASE_ISOLATED === "true"
  && env.RUN_ISOLATED_DB_TESTS === "true" && database.hostname === "127.0.0.1";
if ((!railway && !isolatedTest) || database.search || database.hash) {
  throw new Error("Expected a verified private Railway staging database or an isolated loopback test");
}

const digest = await stagingBaselineDigest();
const migrations = await Promise.all([
  ["0014_scheduled_duration.sql", "c919592f0b7a8448d263a894871411e5ba6ddc32d005f7e9483e8841b59095a9"],
  ["0015_garage_records.sql", "029798e5572ca21a342a682c21ff09255480f331c22ab3345eac12f389632565"],
].map(async ([name, hash]) => {
  const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
  if (createHash("sha256").update(sql).digest("hex") !== hash) throw new Error("Unreviewed migration");
  return sql;
}));

const pool = new Pool(postgresPoolConfig());
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout = '3s'");
  await client.query("SET LOCAL search_path = public, pg_catalog");
  const baseline = await client.query(`SELECT current_database() AS db, schema_sha256,
      pg_try_advisory_xact_lock(1729, 1415) AS locked,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
        AND table_name = 'booking_quotes' AND column_name = 'rebooking' AND data_type = 'jsonb') AS rebooking,
      (${garageColumnsReady}) AS ready
    FROM public.staging_schema_manifest WHERE id = 1`);
  const row = baseline.rows[0];
  if (row?.db !== "dapr_staging" || !row.locked || row.schema_sha256 !== digest || !row.rebooking) {
    throw new Error("Refusing an unknown, unprepared or busy staging database");
  }
  if (!row.ready) {
    for (const sql of migrations) await client.query(sql);
    const check = await client.query(`SELECT (${garageColumnsReady}) AS ready`);
    if (!check.rows[0]?.ready) throw new Error("Incomplete Garage schema");
  }
  await client.query("COMMIT");
  console.log(row.ready ? "Garage schema already current" : "Verified staging migrations 0014 and 0015");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}
