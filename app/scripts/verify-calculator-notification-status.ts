import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalculatorInquirySubmission } from "../src/domain/CalculatorInquirySubmission";
import type { CalculatorInquiryRepository } from "../src/inquiries/repositories/CalculatorInquiryRepository";
import { DatabaseCalculatorInquiryRepository } from "../src/inquiries/repositories/DatabaseCalculatorInquiryRepository";
import { CalculatorInquiryHandler } from "../src/inquiries/server/CalculatorInquiryHandler";
import type { CalculatorInquiryQuoteService } from "../src/inquiries/server/CalculatorInquiryQuoteService";
import type { CalculatorInquiryBitrix24SyncService } from "../src/inquiries/sync/CalculatorInquiryBitrix24SyncService";
import { getCalculatorInquiryNotificationMode, isCalculatorInquiryEmailEnabled, resolveCalculatorInquiryNotificationOutcome } from "../src/inquiries/notifications/CalculatorInquiryNotificationStatus";

const cases = [
  [true, true, "sent", null],
  [true, false, "failed", "CUSTOMER_EMAIL_NOT_CONFIRMED"],
  [false, true, "failed", "INTERNAL_EMAIL_NOT_CONFIRMED"],
  [false, false, "failed", "BOTH_EMAILS_NOT_CONFIRMED"],
] as const;

for (const [internalEmailSent, customerEmailSent, status, error] of cases) {
  test("outcome " + internalEmailSent + "/" + customerEmailSent, () => {
    assert.deepEqual(resolveCalculatorInquiryNotificationOutcome({ internalEmailSent, customerEmailSent }), { status, error });
  });
}

async function withMode(mode: string, run: () => Promise<void>) {
  const old = process.env.CALCULATOR_INQUIRY_NOTIFICATIONS;
  process.env.CALCULATOR_INQUIRY_NOTIFICATIONS = mode;
  try { await run(); } finally {
    if (old === undefined) delete process.env.CALCULATOR_INQUIRY_NOTIFICATIONS;
    else process.env.CALCULATOR_INQUIRY_NOTIFICATIONS = old;
  }
}

for (const mode of ["resend", "console_and_resend", "console", "disabled"] as const) {
  test("mode " + mode, async () => withMode(mode, async () => {
    assert.equal(getCalculatorInquiryNotificationMode(), mode);
    assert.equal(isCalculatorInquiryEmailEnabled(mode), mode.includes("resend"));
  }));
}

type Scenario = { mode: string; internal: boolean; customer: boolean; notifyThrows?: boolean; storeThrows?: boolean; noStore?: boolean };
async function exercise(scenario: Scenario) {
  await withMode(scenario.mode, async () => {
    const events: string[] = [];
    let persistedId: string | undefined;
    const repo: CalculatorInquiryRepository = {
      async save(lead) { events.push("save"); persistedId = lead.id; },
      async findAll() { return []; },
      async findById() { return null; },
      async updateStatus() { return null; },
      async recordNotificationOutcome(id, outcome) {
        assert.equal(id, persistedId);
        assert.deepEqual(outcome, resolveCalculatorInquiryNotificationOutcome({ internalEmailSent: scenario.notifyThrows ? false : scenario.internal, customerEmailSent: scenario.notifyThrows ? false : scenario.customer }));
        events.push("record");
        if (scenario.storeThrows) throw new Error("simulated database failure");
      },
    };
    if (scenario.noStore) delete repo.recordNotificationOutcome;
    const quote = { createTrustedLead() { return { source: "calculator", createdAt: "2026-01-01T00:00:00Z", customer: { name: "Fixture", email: "fixture@example.invalid", phone: "", message: "" }, quote: { totalGross: 123 } }; } } as unknown as CalculatorInquiryQuoteService;
    const sync = { async syncInquiry(id: string) { assert.equal(id, persistedId); events.push("sync"); } } as unknown as CalculatorInquiryBitrix24SyncService;
    const handler = new CalculatorInquiryHandler(repo, { async notify() { events.push("notify"); if (scenario.notifyThrows) throw new Error("simulated notification error"); return { internalEmailSent: scenario.internal, customerEmailSent: scenario.customer }; } }, quote, sync);
    const result = await handler.handle({} as CalculatorInquirySubmission);
    assert.equal(result.success, true);
    assert.equal(result.customerEmailSent, scenario.notifyThrows ? false : scenario.customer);
    assert.equal(result.totalGross, 123);
    assert.deepEqual(events, ["save", "notify", ...(scenario.mode.includes("resend") && !scenario.noStore ? ["record"] : []), "sync"]);
  });
}
for (const [internal, customer] of cases) {
  test("handler " + internal + "/" + customer, async () => exercise({ mode: "resend", internal, customer }));
}
test("handler composite mode", async () => exercise({ mode: "console_and_resend", internal: true, customer: true }));
test("handler disabled", async () => exercise({ mode: "disabled", internal: false, customer: false }));
test("handler console only", async () => exercise({ mode: "console", internal: false, customer: false }));
test("handler provider exception", async () => exercise({ mode: "resend", internal: false, customer: false, notifyThrows: true }));
test("handler DB status failure still syncs, no resend", async () => exercise({ mode: "resend", internal: true, customer: true, storeThrows: true }));
test("handler legacy repository", async () => exercise({ mode: "resend", internal: true, customer: true, noStore: true }));

test("repository writes scoped status with parameterized SQL (mock pool, no network)", async () => {
  const g = globalThis as typeof globalThis & { calculatorInquiryPgPool?: unknown };
  const previousPool = g.calculatorInquiryPgPool;
  const oldUrl = process.env.DATABASE_URL;
  let count = 1;
  let queries = 0;
  const outcome = { status: "failed", error: "CUSTOMER_EMAIL_NOT_CONFIRMED" } as const;
  g.calculatorInquiryPgPool = { async query(sql: string, args: unknown[]) {
    queries++;
    assert.match(sql, /where id = \$1/);
    assert.match(sql, /notification_status = 'pending'/);
    assert.match(sql, /notification_error is not distinct from \$3/);
    assert.deepEqual(args, ["fixture-id", outcome.status, outcome.error]);
    return { rowCount: count };
  } };
  process.env.DATABASE_URL = "postgresql://unused.invalid/never-connect";
  try {
    const repo = new DatabaseCalculatorInquiryRepository();
    await repo.recordNotificationOutcome("fixture-id", outcome);
    count = 0;
    await assert.rejects(() => repo.recordNotificationOutcome("fixture-id", outcome), /NOTIFICATION_STATUS_NOT_UPDATED/);
    assert.equal(queries, 2);
  } finally {
    if (previousPool === undefined) delete g.calculatorInquiryPgPool; else g.calculatorInquiryPgPool = previousPool;
    if (oldUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldUrl;
  }
});
