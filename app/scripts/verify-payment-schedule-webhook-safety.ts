import assert from "node:assert/strict";
import { Bitrix24PaymentScheduleSyncService } from "../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import type { Bitrix24Client } from "../src/integrations/bitrix24/Bitrix24Client";
import type { Bitrix24Config } from "../src/integrations/bitrix24/Bitrix24Config";
import { PAYMENT_SCHEDULE_FIELDS as F } from "../src/lib/payment-schedule-sync-policy";
import { WEBHOOK_DOCUMENT_FIELDS as DOC } from "../src/lib/payment-schedule-webhook-safety";
import { handlePaymentScheduleWebhook } from "../src/lib/payment-schedule-webhook";

type Row = Record<string, unknown>;
type Setup = {
  deal?: Row; stageName?: string; products?: Row[];
  secondProducts?: Row[]; thirdProducts?: Row[];
  total?: unknown; next?: unknown;
  change?: Row; afterWrite?: Row; readFailure?: boolean;
};
const config = { enabled: true, webhookUrl: "https://example.bitrix24.pl/rest/1/fake",
  salesPipelineName: "01 Sprzedaż z pomiarem", dealEntityTypeId: 2 } as unknown as Bitrix24Config;
const base: Row = {
  ID: "123", CATEGORY_ID: "0", STAGE_ID: "NEW", OPPORTUNITY: "100.01", CURRENCY_ID: "PLN",
  DATE_MODIFY: "2026-12-17T10:00:00+01:00", IS_MANUAL_OPPORTUNITY: "N",
  [F.contractDate]: "", [F.paidAmount]: "0|PLN", [F.projectPaid]: "0",
  [F.advancePercent]: "", [F.advanceAmount]: "", [F.stage2Amount]: "", [F.stage3Amount]: "", [F.remainingAmount]: "",
  [DOC[0]]: "", [DOC[1]]: "",
};
const row: Row = { id: 1, productId: 1, ownerId: 123, ownerType: "D", taxIncluded: "Y",
  price: "33.3367", quantity: 3, discountRate: "-5", discountSum: "-1.25", discountTypeId: 2 };
function fake(setup: Setup = {}) {
  let deal = { ...base, ...setup.deal };
  let reads = 0, productReads = 0, writes = 0, guardCalls = 0;
  const methods: string[] = [];
  const client = {
    call: async (method: string, payload: { fields?: Row; filter?: Row }) => {
      methods.push(method);
      if (method === "crm.deal.get") {
        reads++;
        if (reads === 2 && setup.change) deal = { ...deal, ...setup.change };
        if (reads === 3 && setup.afterWrite) deal = { ...deal, ...setup.afterWrite };
        return { result: { ...deal } };
      }
      if (method === "crm.category.list") return { result: { categories: [{ id: 0, name: config.salesPipelineName }] } };
      if (method === "crm.status.list") return { result: [
        { STATUS_ID: "NEW", NAME: "Nowe zapytanie", SORT: 100, SEMANTICS: "" },
        { STATUS_ID: "OTHER", NAME: setup.stageName ?? "Proforma / umowa wysłana", SORT: 900, SEMANTICS: "" },
      ] };
      if (method === "crm.item.productrow.list") {
        productReads++;
        assert.deepEqual(payload.filter, { "=ownerType": "D", "=ownerId": 123 });
        if (setup.readFailure) throw new Error("transport failure");
        const rows = productReads === 2 && setup.secondProducts ? setup.secondProducts :
          productReads === 3 && setup.thirdProducts ? setup.thirdProducts : setup.products ?? [row];
        return { result: { productRows: rows }, total: setup.total ?? rows.length, next: setup.next };
      }
      if (method === "crm.deal.update") {
        writes++;
        assert.deepEqual(payload.fields, { [F.advancePercent]: 30, [F.advanceAmount]: "30.00|PLN",
          [F.stage2Amount]: "50.01|PLN", [F.stage3Amount]: "20.00|PLN", [F.remainingAmount]: "70.01|PLN" });
        deal = { ...deal, ...payload.fields };
        return { result: true };
      }
      throw new Error("UNEXPECTED_METHOD");
    },
  } as unknown as Bitrix24Client;
  return { service: new Bitrix24PaymentScheduleSyncService(client, config), count: () => ({ writes, productReads, guardCalls }),
    methods, guard: () => { guardCalls++; } };
}
async function main() {
  let count = 0;
  const pass = (name: string) => { count++; console.log("PASS: " + name); };
  const clean = fake();
  const preview = await clean.service.syncDeal(123, { apply: false, webhookSafety: true });
  assert.equal(preview.webhookSafety, "ready"); assert.equal(preview.decision?.action, "needs_update");
  assert.deepEqual(clean.count(), { writes: 0, productReads: 1, guardCalls: 0 });
  pass("read-only fractional gross and surcharge");
  const ready = fake();
  const apply = await ready.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: ready.guard });
  assert.equal(apply.applied, true);
  assert.deepEqual(ready.count(), { writes: 1, productReads: 3, guardCalls: 1 });
  assert.deepEqual(ready.methods.slice(-5), ["crm.item.productrow.list", "crm.deal.get", "crm.deal.update", "crm.deal.get", "crm.item.productrow.list"]);
  const repeat = await ready.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: ready.guard });
  assert.equal(repeat.decision?.action, "up_to_date"); assert.equal(repeat.applied, false); assert.equal(ready.count().writes, 1);
  pass("verified single write and idempotent replay");
  const discount = fake({ products: [{ ...row, discountRate: "5", discountSum: "1.25" }] });
  assert.equal((await discount.service.syncDeal(123, { apply: false, webhookSafety: true })).webhookSafety, "ready");
  pass("no double discount");
  const cases: Array<[string, Setup, string]> = [
    ["document stage", { deal: { STAGE_ID: "OTHER" } }, "stage_review_required"],
    ["deferred stage", { deal: { STAGE_ID: "OTHER" }, stageName: "Odroczony — termin" }, "stage_review_required"],
    ["offer exists", { deal: { [DOC[0]]: "MG-123" } }, "document_review_required"],
    ["contract exists", { deal: { [DOC[1]]: "MG-123" } }, "document_review_required"],
    ["missing document field", { deal: { [DOC[0]]: undefined } }, "document_review_required"],
    ["existing amount", { deal: { [F.stage2Amount]: "1|PLN" } }, "existing_schedule_review_required"],
    ["malformed amount", { deal: { [F.stage2Amount]: "invalid" } }, "existing_schedule_review_required"],
    ["missing amount", { deal: { [F.stage2Amount]: undefined } }, "existing_schedule_review_required"],
    ["manual percent", { deal: { [F.advancePercent]: 40 } }, "existing_schedule_review_required"],
    ["other currency", { deal: { CURRENCY_ID: "EUR", [F.paidAmount]: "0|EUR" } }, "deal_data_review_required"],
    ["wrong deal", { deal: { ID: 456 } }, "deal_data_review_required"],
    ["missing modify stamp", { deal: { DATE_MODIFY: undefined } }, "deal_data_review_required"],
    ["empty products", { products: [] }, "product_data_review_required"],
    ["incomplete products", { total: 2 }, "product_data_review_required"],
    ["pagination", { next: 50 }, "product_data_review_required"],
    ["other owner", { products: [{ ...row, ownerId: 124 }] }, "product_data_review_required"],
    ["duplicate rows", { products: [row, row] }, "product_data_review_required"],
    ["invalid price", { products: [{ ...row, price: "oops" }] }, "product_data_review_required"],
    ["zero quantity", { products: [{ ...row, quantity: 0 }] }, "product_data_review_required"],
    ["conflicting adjustment", { products: [{ ...row, discountSum: 1 }] }, "product_data_review_required"],
    ["total mismatch", { products: [{ ...row, price: 33 }] }, "product_total_mismatch"],
    ["fractional deal total", { deal: { OPPORTUNITY: "100.011" } }, "product_total_mismatch"],
    ["read failure", { readFailure: true }, "product_read_failed"],
    ["changed product snapshot", { secondProducts: [{ ...row, productId: 2 }] }, "products_changed_before_write"],
  ];
  for (const [name, setup, status] of cases) {
    const x = fake(setup);
    const result = await x.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: x.guard });
    assert.equal(result.webhookSafety, status, name);
    assert.equal(result.applied, false); assert.equal(x.count().writes, 0);
    pass(name);
  }
  for (const [name, change] of Object.entries({ "document added before write": { [DOC[0]]: "O1" },
    "payment before write": { [F.paidAmount]: "1|PLN" } })) {
    const x = fake({ change });
    const result = await x.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: x.guard });
    assert.equal(result.skippedChangedBeforeWrite, true); assert.equal(x.count().writes, 0);
    pass(name);
  }
  for (const [name, setup] of Object.entries({ "document added after write": { afterWrite: { [DOC[1]]: "C1" } },
    "products changed after write": { thirdProducts: [{ ...row, productId: 2 }] } })) {
    const x = fake(setup);
    await assert.rejects(() => x.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: x.guard }), /PAYMENT_WRITE_UNVERIFIED/);
    assert.equal(x.count().writes, 1);
    pass(name);
  }
  const missingLock = fake();
  await assert.rejects(() => missingLock.service.syncDeal(123, { apply: true, webhookSafety: true }), /PAYMENT_WEBHOOK_LOCK_GUARD_MISSING/);
  assert.equal(missingLock.count().writes, 0); pass("missing lock guard blocks write");
  for (const [name, deal] of Object.entries({
    "paid deal": { [F.paidAmount]: "1|PLN" },
    "signed deal": { [F.contractDate]: "2026-12-17" },
    "outside sales pipeline": { CATEGORY_ID: "2" },
    "zero total": { OPPORTUNITY: "0" },
  })) {
    const x = fake({ deal });
    const result = await x.service.syncDeal(123, { apply: true, webhookSafety: true, assertWriteAllowed: x.guard });
    assert.equal(result.applied, false);
    assert.deepEqual(x.count(), { writes: 0, productReads: 0, guardCalls: 0 });
    pass(name + " skips product calls");
  }
  const lock = fake();
  await assert.rejects(() => lock.service.syncDeal(123, { apply: true, webhookSafety: true,
    assertWriteAllowed: () => { throw new Error("LOCK_LOST"); } }), /LOCK_LOST/);
  assert.equal(lock.count().writes, 0); pass("lock health before write");
  const x = fake({ deal: { [DOC[0]]: "PRIVATE_DOCUMENT_NUMBER" } });
  const logs: Row[] = [];
  const response = await handlePaymentScheduleWebhook(new Request("https://example.test/api", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "ONCRMDEALUPDATE", data: { FIELDS: { ID: 123 } },
      auth: { application_token: "test-token", domain: "example.bitrix24.pl" } }),
  }), { getConfig: () => config, sync: (_config, id, write) =>
    x.service.syncDeal(id, { apply: write, webhookSafety: true }), log: entry => logs.push(entry) },
  { NODE_ENV: "production", BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE: "observe_all", BITRIX24_OUTGOING_WEBHOOK_TOKEN: "test-token" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, code: "document_review_required", applied: false });
  assert.equal(logs[0]?.safety, "document_review_required");
  assert.equal(JSON.stringify(logs).includes("PRIVATE_DOCUMENT_NUMBER"), false);
  assert.equal(x.count().writes, 0); pass("read-only webhook logs sanitized hold reason");
  console.log("PAYMENT WEBHOOK SAFETY PASS: " + count);
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
