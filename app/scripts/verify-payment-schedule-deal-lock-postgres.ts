import { randomInt } from "node:crypto";
import { loadEnvConfig } from "@next/env";
import { getCalculatorInquiryDatabasePool } from "../src/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { runPaymentScheduleWithDealLock as run } from "../src/lib/payment-schedule-deal-lock";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function check(condition: unknown, name: string) {
  if (!condition) throw new Error(`FAIL: ${name}`);
  console.log(`PASS: ${name}`);
}

async function main() {
  const envDir = process.argv[2];
  if (!envDir) throw new Error("ENV_DIR_REQUIRED");
  loadEnvConfig(envDir);
  const pool = getCalculatorInquiryDatabasePool();
  try {
    if ((pool.options.max ?? 10) < 2) throw new Error("TWO_DB_CONNECTIONS_REQUIRED");
    const id = randomInt(1_900_000_000, 2_100_000_000);
    const entered = gate();
    const release = gate();
    const holder = run(() => pool, id, true, async () => {
      entered.open();
      await release.promise;
      return "holder";
    });
    let attempted = 0;
    try {
      await Promise.race([entered.promise, holder.then(() => {
        throw new Error("HOLDER_ENDED_EARLY");
      })]);
      check(true, "first transaction acquired lock");
      const other = await run(() => pool, id + 1, true, async () => "other");
      check(other === "other", "different deal key proceeds while first is locked");
      let code: unknown;
      const started = Date.now();
      try {
        await run(() => pool, id, true, async () => { attempted++; });
      } catch (error) {
        code = (error as { code?: string })?.code;
      }
      check(code === "55P03" && attempted === 0 && Date.now() - started >= 4000,
        "same key waits and times out without executing callback");
    } finally {
      release.open();
      await holder;
    }
    check(await run(() => pool, id, true, async () => "reacquired") === "reacquired",
      "lock released after successful transaction");
    const sentinel = new Error("EXPECTED_TEST_FAILURE");
    let caught: unknown;
    try {
      await run(() => pool, id, true, async () => { throw sentinel; });
    } catch (error) { caught = error; }
    check(caught === sentinel, "callback failure propagated without retry");
    check(await run(() => pool, id, true, async () => true),
      "lock released after failed callback");
    console.log("PAYMENT POSTGRES LOCK PASS: 6");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : "";
  // Avoid printing database URLs, hostnames or credentials in driver errors.
  console.error("PAYMENT POSTGRES LOCK FAILED", code ?? "", /^(FAIL: |ENV_DIR_REQUIRED$|TWO_DB_CONNECTIONS_REQUIRED$|HOLDER_ENDED_EARLY$)/.test(message) ? message : "");
  process.exitCode = 1;
});
