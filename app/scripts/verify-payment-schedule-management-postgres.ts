import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import type { PoolClient } from "pg";
import { getCalculatorInquiryDatabasePool } from "../src/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { createPaymentScheduleManagement } from "../src/lib/payment-schedule-management";

const TABLE = "public.moonglass_payment_schedule_management";
const CONFIRM = "MOONGLASS_CREATE_PAYMENT_REGISTRY_V1";
const DDL = `CREATE TABLE IF NOT EXISTS public.moonglass_payment_schedule_management (
  portal_host text NOT NULL CHECK (portal_host <> ''),
  deal_id integer NOT NULL CHECK (deal_id > 0),
  schedule_fingerprint text NOT NULL CHECK (schedule_fingerprint ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (portal_host, deal_id)
);`;

type Args = { envDir: string; apply: boolean; expectedDatabase?: string };
function parseArgs(args: string[]): Args {
  if (args.length === 2 && args[0] === "--verify" && path.isAbsolute(args[1])) {
    return { envDir: args[1], apply: false };
  }
  if (args.length === 4 && args[0] === "--apply" && path.isAbsolute(args[1]) &&
      args[2] === "--confirm=" + CONFIRM && /^--expected-db=[a-f0-9]{64}$/.test(args[3])) {
    return { envDir: args[1], apply: true, expectedDatabase: args[3].slice("--expected-db=".length) };
  }
  throw new Error("INVALID_ARGUMENTS");
}
function migration(source: string): string {
  const match = /BEGIN;\s*([\s\S]*?)\s*COMMIT;\s*$/.exec(source.replace(/\r\n/g, "\n"));
  if (!match || match[1] !== DDL) throw new Error("MIGRATION_CONTENT_MISMATCH");
  // Fail rather than silently accepting a table created concurrently.
  return match[1].replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE");
}
function check(condition: unknown, name: string) {
  if (!condition) throw new Error("CHECK_FAILED:" + name);
  console.log("PASS: " + name);
}
async function exists(client: PoolClient): Promise<boolean> {
  const result = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [TABLE]);
  return result.rows[0]?.present === true;
}
async function databaseIdentity(client: PoolClient): Promise<string> {
  const result = await client.query("SELECT current_database() AS db, current_user AS role_name, inet_server_addr()::text AS addr, inet_server_port() AS port");
  const row = result.rows[0];
  if (!row || typeof row.db !== "string" || typeof row.role_name !== "string") throw new Error("DATABASE_IDENTITY_UNAVAILABLE");
  return createHash("sha256").update(JSON.stringify([row.db, row.role_name, row.addr, row.port])).digest("hex");
}
async function exercise(client: PoolClient): Promise<void> {
  // Synthetic portal namespaces, isolated from the real CRM. No network CRM calls.
  const testHost = "test-" + randomUUID() + ".invalid";
  const otherHost = "other-" + randomUUID() + ".invalid";
  const id = 1;
  const oldHash = "a".repeat(64), newHash = "b".repeat(64);
  const query = (sql: string, values: (string | number)[]) => client.query(sql, values);
  const store = createPaymentScheduleManagement(testHost, query, query);
  const other = createPaymentScheduleManagement(otherHost, query, query);
  const readOnly = createPaymentScheduleManagement(testHost, query);

  check(await store.read(id) === null, "unregistered deal has no registry record");
  await store.replace(id, null, oldHash);
  check(await store.read(id) === oldHash, "initial insert and readback");
  check(await other.read(id) === null, "portal namespace isolated");
  await other.replace(id, null, newHash);
  check(await other.read(id) === newHash && await store.read(id) === oldHash, "same ID can exist in another portal");
  let duplicate = false;
  try { await store.replace(id, null, newHash); }
  catch (error) { duplicate = error instanceof Error && error.message === "PAYMENT_MANAGEMENT_RECORD_CHANGED"; }
  check(duplicate && await store.read(id) === oldHash, "duplicate registration denied");
  let conflict = false;
  try { await store.replace(id, newHash, newHash); }
  catch (error) { conflict = error instanceof Error && error.message === "PAYMENT_MANAGEMENT_RECORD_CHANGED"; }
  check(conflict && await store.read(id) === oldHash, "incorrect previous fingerprint denied");
  await store.replace(id, oldHash, newHash);
  check(await store.read(id) === newHash, "verified compare-and-set update");
  let denied = false;
  try { await readOnly.replace(id, newHash, oldHash); }
  catch (error) { denied = error instanceof Error && error.message === "PAYMENT_MANAGEMENT_WRITE_NOT_ALLOWED"; }
  check(denied && await readOnly.read(id) === newHash, "read-only adapter cannot change record");

  // Test database constraints, independently of TypeScript validation.
  await client.query("SAVEPOINT constraint_probe");
  let constraint = false;
  try {
    await client.query("INSERT INTO public.moonglass_payment_schedule_management (portal_host, deal_id, schedule_fingerprint) VALUES ($1, $2, $3)",
      [testHost, id + 1, "invalid"]);
  } catch (error) { constraint = (error as { code?: string })?.code === "23514"; }
  finally { await client.query("ROLLBACK TO SAVEPOINT constraint_probe"); }
  check(constraint, "database rejects malformed fingerprint");
  await client.query("RELEASE SAVEPOINT constraint_probe");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ddl = migration(readFileSync(path.resolve("scripts/sql/moonglass-payment-schedule-management-v1.sql"), "utf8"));
  loadEnvConfig(args.envDir);
  if (process.env.BITRIX24_PAYMENT_SCHEDULE_MANAGEMENT_MODE &&
      process.env.BITRIX24_PAYMENT_SCHEDULE_MANAGEMENT_MODE !== "off") throw new Error("REGISTRY_MUST_REMAIN_OFF");
  const pool = getCalculatorInquiryDatabasePool();
  let client: PoolClient | undefined;
  let transaction = false, commitStarted = false, finished = false;
  try {
    client = await pool.connect();
    const fingerprint = await databaseIdentity(client);
    console.log("DATABASE_FINGERPRINT: " + fingerprint);
    if (args.apply && args.expectedDatabase !== fingerprint) throw new Error("DATABASE_IDENTITY_CHANGED");
    check(!(await exists(client)), "registry table absent before migration");
    await client.query("BEGIN");
    transaction = true;
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    await client.query(ddl);
    check(await exists(client), "registry schema created inside transaction");
    await client.query("SAVEPOINT registry_probe");
    await exercise(client);
    await client.query("ROLLBACK TO SAVEPOINT registry_probe");
    await client.query("RELEASE SAVEPOINT registry_probe");
    const result = await client.query("SELECT count(*)::text AS count FROM public.moonglass_payment_schedule_management");
    check(result.rows[0]?.count === "0", "test records completely rolled back");
    if (args.apply) {
      commitStarted = true;
      await client.query("COMMIT");
      transaction = false;
      check(await exists(client), "registry table persisted");
      const persisted = await client.query("SELECT count(*)::text AS count FROM public.moonglass_payment_schedule_management");
      check(persisted.rows[0]?.count === "0", "persisted registry empty");
      finished = true;
      console.log("PAYMENT REGISTRY MIGRATION APPLIED AND VERIFIED — 0 CRM WRITES");
    } else {
      await client.query("ROLLBACK");
      transaction = false;
      check(!(await exists(client)), "migration rolled back; registry table still absent");
      finished = true;
      console.log("PAYMENT REGISTRY MIGRATION VERIFY PASS — 0 CRM WRITES; 0 PERSISTED DATABASE CHANGES");
    }
  } catch (error) {
    if (transaction && !commitStarted && client) {
      try { await client.query("ROLLBACK"); }
      catch { /* destroy the connection below */ }
    }
    if (commitStarted) throw new Error("MIGRATION_OUTCOME_UNCERTAIN_DO_NOT_RETRY");
    throw error;
  } finally {
    client?.release(!finished);
    await pool.end();
  }
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  const code = (error as { code?: unknown })?.code;
  const safe = /^(INVALID_ARGUMENTS|MIGRATION_CONTENT_MISMATCH|REGISTRY_MUST_REMAIN_OFF|DATABASE_IDENTITY_UNAVAILABLE|DATABASE_IDENTITY_CHANGED|MIGRATION_OUTCOME_UNCERTAIN_DO_NOT_RETRY|CHECK_FAILED:[a-zA-Z0-9 ;,-]+)$/.test(message)
    ? message : typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "REVIEW_LOCALLY";
  console.error("PAYMENT REGISTRY MIGRATION FAILED: " + safe);
  process.exitCode = 1;
});
