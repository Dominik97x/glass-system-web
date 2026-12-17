import { handlePaymentScheduleWebhook } from "../src/lib/payment-schedule-webhook";
import { Bitrix24PaymentScheduleSyncService } from "../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { PAYMENT_SCHEDULE_FIELDS as f } from "../src/lib/payment-schedule-sync-policy";
import type { Bitrix24Client } from "../src/integrations/bitrix24/Bitrix24Client";
import type { Bitrix24Config } from "../src/integrations/bitrix24/Bitrix24Config";

let count = 0;
function check(ok: unknown, name: string) {
  if (!ok) throw new Error(`FAIL: ${name}`);
  count++; console.log(`PASS: ${name}`);
}
const env = { NODE_ENV: "production", BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "observe", BITRIX24_OUTGOING_WEBHOOK_TOKEN: "test-token", BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID: "123" };
const config = { enabled: true, webhookUrl: "https://example.bitrix24.pl/rest/1/fake", salesPipelineName: "01 Sprzedaż z pomiarem", dealEntityTypeId: 2 } as unknown as Bitrix24Config;
let calls: boolean[] = [];
let logs: Record<string, unknown>[] = [];
const deps = { getConfig: () => config, sync: async (_: Bitrix24Config, _id: number, apply: boolean) => { calls.push(apply); return { applied: apply, skippedOutsideSalesPipeline: false, decision: { action: "needs_update" } }; }, log: (entry: Record<string, unknown>) => { logs.push(entry); } };
function request(id: unknown = 123, token = "test-token", domain = "example.bitrix24.pl", event = "ONCRMDEALUPDATE") {
  return new Request("https://example.test/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event, data: { FIELDS: { ID: id } }, auth: { application_token: token, domain } }) });
}
async function invoke(name: string, req: Request, overrides: Record<string, string | undefined>, status: number, writes: boolean[], code?: string) {
  calls = []; logs = [];
  const response = await handlePaymentScheduleWebhook(req, deps, { ...env, ...overrides });
  const body = await response.json();
  check(response.status === status && JSON.stringify(calls) === JSON.stringify(writes) && (!code || body.code === code) && !JSON.stringify(logs).includes("test-token"), name);
}
const deal = { CATEGORY_ID: "0", STAGE_ID: "MG_MEASDONE", OPPORTUNITY: "32926.72", CURRENCY_ID: "PLN", IS_MANUAL_OPPORTUNITY: "N", [f.contractDate]: "", [f.paidAmount]: "0|PLN", [f.projectPaid]: "0", [f.advancePercent]: "30", [f.advanceAmount]: "10202.02|PLN", [f.stage2Amount]: "17003.36|PLN", [f.stage3Amount]: "6801.34|PLN", [f.remainingAmount]: "23804.70|PLN" };
function fake(options: { change?: Record<string, unknown>; afterWrite?: Record<string, unknown>; failReadback?: boolean; fail?: boolean; outside?: boolean } = {}) {
  let current: Record<string, unknown> = { ...deal, ...(options.outside ? { CATEGORY_ID: "2" } : {}) };
  let reads = 0, writes = 0;
  const client = { call: async (method: string, payload: { fields?: Record<string, unknown> }) => {
    if (method === "crm.deal.get") { reads++; if (reads === 3 && options.failReadback) throw new Error("read failed"); if (reads === 3 && options.afterWrite) current = { ...current, ...options.afterWrite }; if (reads === 2 && options.change) current = { ...current, ...options.change }; return { result: { ...current } }; }
    if (method === "crm.category.list") return { result: { categories: [{ id: 0, name: config.salesPipelineName }] } };
    if (method === "crm.status.list") return { result: [{ STATUS_ID: "MG_NEW", NAME: "Nowe zapytanie", SORT: 100, SEMANTICS: "" }, { STATUS_ID: "MG_MEASDONE", NAME: "Pomiar wykonany", SORT: 900, SEMANTICS: "" }] };
    if (method === "crm.deal.update") { writes++; if (options.fail) return { result: false }; current = { ...current, ...payload.fields }; return { result: true }; }
    throw new Error("Unexpected API method");
  } } as unknown as Bitrix24Client;
  return { service: new Bitrix24PaymentScheduleSyncService(client, config), writes: () => writes, current: () => current };
}
async function main() {
  await invoke("default off", request(), { BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: undefined }, 503, [], "DISABLED");
  await invoke("invalid mode", request(), { BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "live" }, 503, [], "DISABLED");
  await invoke("observe no writes", request(), {}, 200, [false], "needs_update");
  await invoke("pilot allowed deal", request(), { BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "pilot" }, 200, [true], "needs_update");
  await invoke("other deal no CRM calls", request(124), {}, 200, [], "OUTSIDE_PILOT");
  const all = { BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "observe_all" };
  await invoke("observe_all first deal dry run", request(123), all, 200, [false], "needs_update");
  await invoke("observe_all other deal dry run", request(124), all, 200, [false], "needs_update");
  await invoke("observe_all without pilot ID", request(177), { ...all, BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID: undefined }, 200, [false], "needs_update");
  await invoke("observe_all ignores invalid pilot ID", request(177), { ...all, BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID: "bad" }, 200, [false], "needs_update");
  await invoke("observe_all wrong token denied", request(177, "wrong"), all, 401, [], "UNAUTHORIZED");
  await invoke("observe_all wrong domain denied", request(177, "test-token", "other.example"), all, 401, [], "UNAUTHORIZED");
  await invoke("observe_all unsupported event denied", request(177, "test-token", "example.bitrix24.pl", "ONCRMDEALADD"), all, 400, [], "UNSUPPORTED_EVENT");
  await invoke("active remains disabled", request(177), { BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "active" }, 503, [], "DISABLED");
  await invoke("invalid pilot ID", request(), { BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID: "123,124" }, 503, [], "PILOT_NOT_CONFIGURED");
  await invoke("missing pilot ID", request(), { BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID: undefined }, 503, [], "PILOT_NOT_CONFIGURED");
  await invoke("wrong token", request(123, "wrong"), {}, 401, [], "UNAUTHORIZED");
  await invoke("missing token", request(), { BITRIX24_OUTGOING_WEBHOOK_TOKEN: undefined }, 401, [], "UNAUTHORIZED");
  await invoke("wrong domain", request(123, "test-token", "other.example"), {}, 401, [], "UNAUTHORIZED");
  await invoke("missing domain", request(123, "test-token", ""), {}, 401, [], "UNAUTHORIZED");
  await invoke("unsupported event", request(123, "test-token", "example.bitrix24.pl", "ONCRMDEALADD"), {}, 400, [], "UNSUPPORTED_EVENT");
  await invoke("invalid deal id", request([123]), {}, 400, [], "INVALID_REQUEST");
  const form = new URLSearchParams({ event: "ONCRMDEALUPDATE", "data[FIELDS][ID]": "123", "auth[application_token]": "test-token", "auth[domain]": "example.bitrix24.pl" });
  await invoke("form encoded event", new Request("https://example.test/api", { method: "POST", body: form }), {}, 200, [false], "needs_update");
  const local = () => new Request("https://example.test/api", { method: "POST", headers: { "content-type": "application/json" }, body: '{"dealId":123}' });
  await invoke("production local test denied", local(), {}, 400, [], "INVALID_REQUEST");
  await invoke("development local test dry run", local(), { NODE_ENV: "development" }, 200, [false]);
  const a = fake();
  check(!(await a.service.syncDeal(123, { apply: false })).applied && a.writes() === 0, "service dry-run");
  const two = await Promise.all([a.service.syncDeal(123, { apply: true }), a.service.syncDeal(123, { apply: true })]);
  check(two[0].applied && !two[1].applied && a.writes() === 1 && a.current()[f.remainingAmount] === "23048.70|PLN", "same-process duplicate events serialized");
  for (const [name, change] of Object.entries({ "new payment": { [f.paidAmount]: "1|PLN" }, "signed contract": { [f.contractDate]: "2026-12-15" }, "changed total": { OPPORTUNITY: "33000" }, "changed pipeline": { CATEGORY_ID: "2" }, "missing payment safety field": { [f.paidAmount]: undefined } })) {
    const b = fake({ change }); const r = await b.service.syncDeal(123, { apply: true });
    check(!r.applied && r.skippedChangedBeforeWrite && b.writes() === 0, `prewrite recheck: ${name}`);
  }
  const outside = fake({ outside: true });
  check((await outside.service.syncDeal(123, { apply: true })).skippedOutsideSalesPipeline && outside.writes() === 0, "outside sales skipped");
  const failure = fake({ fail: true }); let failed = false;
  try { await failure.service.syncDeal(123, { apply: true }); } catch { failed = true; }
  check(failed && failure.writes() === 1, "unconfirmed write not retried");
  for (const [name, options] of Object.entries({
    "wrong advance percent": { afterWrite: { [f.advancePercent]: "31" } },
    "wrong advance": { afterWrite: { [f.advanceAmount]: "1|PLN" } },
    "wrong stage2": { afterWrite: { [f.stage2Amount]: "1|PLN" } },
    "wrong stage3": { afterWrite: { [f.stage3Amount]: "1|PLN" } },
    "wrong remaining": { afterWrite: { [f.remainingAmount]: "1|PLN" } },
    "changed total": { afterWrite: { OPPORTUNITY: "33000" } },
    "new payment": { afterWrite: { [f.paidAmount]: "1|PLN" } },
    "changed pipeline": { afterWrite: { CATEGORY_ID: "2" } },
    "readback failure": { failReadback: true },
  })) {
    const b = fake(options); let unverified = false;
    try { await b.service.syncDeal(123, { apply: true }); }
    catch (error) { unverified = error instanceof Error && error.message === "PAYMENT_WRITE_UNVERIFIED"; }
    check(unverified && b.writes() === 1, `postwrite: ${name}`);
  }
  const expectedDeal = { totalGross: 32926.72, currency: "PLN", categoryId: 0, stageId: "MG_MEASDONE" };
  for (const [name, changed] of Object.entries({
    total: { totalGross: 33000 }, currency: { currency: "EUR" },
    pipeline: { categoryId: 1 }, stage: { stageId: "MG_NEW" },
  })) {
    const b = fake(); let denied = false;
    try { await b.service.syncDeal(123, { apply: true, expectedDeal: { ...expectedDeal, ...changed } }); }
    catch (error) { denied = error instanceof Error && error.message === "PAYMENT_EXPECTED_DEAL_CHANGED"; }
    check(denied && b.writes() === 0, "expected VAT deal mismatch: " + name);
  }
  const lockLost = fake(); let blocked = false;
  try { await lockLost.service.syncDeal(123, { apply: true, expectedDeal, assertWriteAllowed: () => { throw new Error("LOCK_LOST"); } }); }
  catch (error) { blocked = error instanceof Error && error.message === "LOCK_LOST"; }
  check(blocked && lockLost.writes() === 0, "payment write blocked by lock guard");
  const expectedMatch = fake();
  check((await expectedMatch.service.syncDeal(123, { apply: true, expectedDeal })).applied && expectedMatch.writes() === 1,
    "expected VAT deal matches");
  console.log(`PAYMENT WEBHOOK PASS: ${count}`);
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
