import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { runPaymentScheduleWithDealLock as run } from "../src/lib/payment-schedule-deal-lock";

let count = 0;
function check(ok: unknown, name: string) {
  if (!ok) throw new Error(`FAIL: ${name}`);
  count++; console.log(`PASS: ${name}`);
}
function fake(failAt = "", rollbackFails = false) {
  const calls: string[] = [];
  let released: boolean | undefined;
  let keys: unknown[] | undefined;
  let operations = 0;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string, values?: unknown[]) {
      const step = sql.startsWith("SELECT") ? "LOCK" : sql.startsWith("SET") ? "TIMEOUT" : sql;
      calls.push(step);
      if (step === "LOCK") keys = values;
      if (step === failAt || (step === "ROLLBACK" && rollbackFails)) throw new Error(step);
    },
    release(destroy: boolean) { released = destroy; calls.push("RELEASE"); },
  });
  const pool = { async connect() {
    calls.push("CONNECT");
    if (failAt === "CONNECT") throw new Error("CONNECT");
    return client;
  } } as unknown as Pool;
  return { calls, client, getPool: () => pool, released: () => released, keys: () => keys,
    operations: () => operations, operation: async () => { operations++; calls.push("CRM"); return 42; } };
}
async function fails(operation: () => Promise<unknown>) {
  try { await operation(); return false; } catch { return true; }
}
async function main() {
  const dry = fake();
  check(await run(() => { throw new Error("must not access DB"); }, 209, false, dry.operation) === 42 && dry.calls.join() === "CRM", "dry run requires no DB");
  const ok = fake();
  check(await run(ok.getPool, 209, true, ok.operation) === 42 && ok.calls.join() === "CONNECT,BEGIN,TIMEOUT,LOCK,CRM,COMMIT,RELEASE" && ok.released() === false && ok.keys()?.[1] === 209, "one transaction covers CRM operation");
  const other = fake();
  await run(other.getPool, 177, true, other.operation);
  check(other.keys()?.[0] === ok.keys()?.[0] && other.keys()?.[1] === 177, "stable namespace and distinct deal keys");
  const invalid = fake();
  check(await fails(() => run(invalid.getPool, 2_147_483_648, true, invalid.operation)) && invalid.calls.length === 0, "invalid lock ID denied");
  for (const step of ["CONNECT", "BEGIN", "TIMEOUT", "LOCK"]) {
    const f = fake(step);
    check(await fails(() => run(f.getPool, 209, true, f.operation)) && f.operations() === 0 && (step === "CONNECT" || f.released() === true), `${step} failure prevents CRM operation`);
  }
  const crm = fake();
  check(await fails(() => run(crm.getPool, 209, true, async () => { await crm.operation(); throw new Error("CRM"); })) && crm.operations() === 1 && crm.calls.includes("ROLLBACK") && crm.released() === true, "CRM failure rolls back without retry");
  const commit = fake("COMMIT");
  check(await fails(() => run(commit.getPool, 209, true, commit.operation)) && commit.operations() === 1 && commit.released() === true, "uncertain commit never retries CRM");
  const rollback = fake("LOCK", true);
  check(await fails(() => run(rollback.getPool, 209, true, rollback.operation)) && rollback.operations() === 0 && rollback.released() === true, "failed rollback destroys connection");
  const lost = fake();
  check(await fails(() => run(lost.getPool, 209, true, async () => { await lost.operation(); lost.client.emit("error", new Error("lost")); return 42; })) && lost.operations() === 1 && !lost.calls.includes("COMMIT") && lost.released() === true, "connection loss is not reported as success");
  const lostBeforeWrite = fake();
  check(await fails(() => run(lostBeforeWrite.getPool, 209, true, async (assertLockHealthy) => {
    lostBeforeWrite.client.emit("error", new Error("lost"));
    assertLockHealthy();
    return lostBeforeWrite.operation();
  })) && lostBeforeWrite.operations() === 0, "lock health guard blocks next external write");
  const registry = fake();
  await run(registry.getPool, 209, true, async (guard, client) => {
    if (!client || !Object.is(client, registry.client)) throw new Error("WRONG_TRANSACTION_CLIENT");
    guard();
    await client.query("REGISTRY_WRITE");
  });
  check(registry.calls.join() === "CONNECT,BEGIN,TIMEOUT,LOCK,REGISTRY_WRITE,COMMIT,RELEASE",
    "registry shares locked transaction client");
  const registryDry = fake();
  await run(registryDry.getPool, 209, false, async (_guard, client) => {
    if (client !== undefined) throw new Error("UNEXPECTED_TRANSACTION_CLIENT");
  });
  check(registryDry.calls.length === 0, "dry run exposes no write transaction");
  console.log(`PAYMENT DEAL LOCK PASS: ${count}`);
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
