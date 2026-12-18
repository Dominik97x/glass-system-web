import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import type { Bitrix24Client } from "../src/integrations/bitrix24/Bitrix24Client";
import type { Bitrix24Config } from "../src/integrations/bitrix24/Bitrix24Config";
import { registerCreatedInquiryPaymentSchedule } from "../src/inquiries/sync/CreatedInquiryPaymentScheduleRegistration";
import { currentScheduleFingerprint } from "../src/lib/payment-schedule-management";
import { PAYMENT_SCHEDULE_FIELDS as F } from "../src/lib/payment-schedule-sync-policy";
import { WEBHOOK_DOCUMENT_FIELDS as DOC } from "../src/lib/payment-schedule-webhook-safety";

type Row = Record<string, unknown>;
const WEB = "UF_CRM_DEAL_MG_WEB_INQUIRY_ID", LOCAL = "UF_CRM_DEAL_MG_LOCAL_LEAD_ID";
const TOTAL = "UF_CRM_DEAL_MG_SERVER_TOTAL_GROSS", SYNC = "UF_CRM_DEAL_MG_SYNC_STATUS";
const MODE = "BITRIX24_PAYMENT_SCHEDULE_INQUIRY_REGISTRATION_MODE", MANAGEMENT = "BITRIX24_PAYMENT_SCHEDULE_MANAGEMENT_MODE";
const config = {
  enabled: true, webhookUrl: "https://example.bitrix24.pl/rest/1/fake", dealEntityTypeId: 2, dealOwnerType: "D",
  salesPipelineName: "01 Sprzedaż z pomiarem", newInquiryStageName: "Nowe zapytanie",
} as Bitrix24Config;
const amounts = { [F.advancePercent]: 30, [F.advanceAmount]: "30.00|PLN", [F.stage2Amount]: "50.01|PLN",
  [F.stage3Amount]: "20.00|PLN", [F.remainingAmount]: "70.01|PLN" };
const fields: Row = { xmlId: "test-inquiry-123", categoryId: 0, stageId: "NEW", currencyId: "PLN",
  isManualOpportunity: false, contactIds: [321], [WEB]: "test-inquiry-123", [LOCAL]: "test-inquiry-123",
  [TOTAL]: "100.01|PLN", ...amounts };
const created = { dealId: 123, inquiryId: "test-inquiry-123", contactId: 321, fields, syncedStatus: 42 };
const deal: Row = { ID: "123", CATEGORY_ID: "0", STAGE_ID: "NEW", OPPORTUNITY: "100.01", CURRENCY_ID: "PLN",
  DATE_MODIFY: "2026-12-17T10:00:00+01:00", IS_MANUAL_OPPORTUNITY: "N",
  [WEB]: "test-inquiry-123", [LOCAL]: "test-inquiry-123", [TOTAL]: "100.01|PLN", [SYNC]: "42",
  [F.contractDate]: "", [F.paidAmount]: "0|PLN", [F.projectPaid]: "0", [DOC[0]]: "", [DOC[1]]: "", ...amounts };
const product: Row = { id: 1, productId: 1, ownerId: 123, ownerType: "D", taxIncluded: "Y",
  price: "100.01", quantity: 1, discountRate: 0, discountSum: 0 };
type Setup = {
  deal?: Row; fields?: Row; local?: Row; secondDeal?: Row; thirdDeal?: Row;
  products?: Row[]; secondProducts?: Row[]; thirdProducts?: Row[];
  existing?: string; insertConflict?: boolean; readbackFailure?: boolean;
  lockFailure?: boolean; commitFailure?: boolean; dbFailure?: boolean;
  mode?: string; management?: string;
};
function fake(setup: Setup = {}) {
  let records = setup.existing ?? null, prior = records, transaction = false, locks = 0, writes = 0, attempts = 0, reads = 0, productReads = 0, poolGets = 0, crmCalls = 0;
  let live = { ...deal, ...setup.deal };
  const client = {
    async call(method: string, payload: Row) {
      crmCalls++;
      if (method === "crm.deal.get") {
        assert.equal(payload.id, 123); reads++;
        if (reads === 2) live = { ...live, ...setup.secondDeal };
        if (reads === 3) live = { ...live, ...setup.thirdDeal };
        return { result: { ...live } };
      }
      if (method === "crm.category.list") return { result: { categories: [{ id: 0, name: config.salesPipelineName }] } };
      if (method === "crm.status.list") return { result: [
        { STATUS_ID: "NEW", NAME: "Nowe zapytanie", SORT: 100, SEMANTICS: "" },
        { STATUS_ID: "OTHER", NAME: "Zakwalifikowany", SORT: 400, SEMANTICS: "" },
      ] };
      if (method === "crm.item.productrow.list") {
        productReads++;
        assert.deepEqual(payload.filter, { "=ownerType": "D", "=ownerId": 123 });
        const rows = productReads === 2 && setup.secondProducts ? setup.secondProducts :
          productReads === 3 && setup.thirdProducts ? setup.thirdProducts : setup.products ?? [product];
        return { result: { productRows: rows }, total: rows.length };
      }
      throw new Error("UNEXPECTED_CRM_METHOD");
    },
  } as unknown as Pick<Bitrix24Client, "call">;
  class MockClient extends EventEmitter {
    async query(sql: string, values: unknown[] = []) {
      if (setup.dbFailure) throw new Error("database credentials must not be logged");
      if (sql === "BEGIN") { prior = records; transaction = true; return { rows: [], rowCount: 0 }; }
      if (sql === "ROLLBACK") { records = prior; transaction = false; return { rows: [], rowCount: 0 }; }
      if (sql === "COMMIT") {
        if (setup.commitFailure) throw new Error("uncertain commit");
        transaction = false; return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SET LOCAL")) return { rows: [], rowCount: 0 };
      if (sql.includes("pg_advisory_xact_lock")) {
        assert.equal(transaction, true); assert.equal(values[1], 123); locks++;
        if (setup.lockFailure) throw new Error("lock failed");
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SELECT bitrix24_sync_status")) {
        assert.deepEqual(values, ["test-inquiry-123"]);
        return { rows: [{ bitrix24_sync_status: "synced", bitrix24_deal_id: 123, bitrix24_contact_id: 321, ...setup.local }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT schedule_fingerprint")) {
        assert.deepEqual(values, ["example.bitrix24.pl", 123]);
        const hash = setup.readbackFailure && writes ? null : records;
        return { rows: hash ? [{ schedule_fingerprint: hash }] : [], rowCount: hash ? 1 : 0 };
      }
      if (sql.startsWith("INSERT INTO")) {
        attempts++; assert.equal(transaction, true); assert.equal(locks, 1);
        assert.deepEqual(values, ["example.bitrix24.pl", 123, currentScheduleFingerprint(deal, 123)]);
        if (setup.insertConflict || records) return { rows: [], rowCount: 0 };
        records = String(values[2]); writes++; return { rows: [], rowCount: 1 };
      }
      throw new Error("UNEXPECTED_SQL");
    }
    release() { assert.equal(transaction, false); }
  }
  const db = new MockClient();
  const pool = { query: db.query.bind(db), connect: async () => db } as unknown as Pool;
  const deps = { client, config, getPool: () => { poolGets++; return pool; },
    env: { NODE_ENV: "test" as const, [MODE]: setup.mode ?? "enabled", [MANAGEMENT]: setup.management ?? "enabled" } };
  return { run: () => registerCreatedInquiryPaymentSchedule({ ...created, fields: { ...fields, ...setup.fields } }, deps),
    counts: () => ({ records, locks, writes, attempts, reads, productReads, poolGets, crmCalls }) };
}
async function main() {
  let count = 0;
  function pass(name: string) { count++; console.log("PASS: " + name); }
  for (const [mode, expected] of [["off", "off"], ["invalid", "review_required"]]) {
    const x = fake({ mode }); assert.equal(await x.run(), expected);
    assert.equal(x.counts().poolGets, 0); assert.equal(x.counts().crmCalls, 0); pass(mode + " mode");
  }
  const disabled = fake({ management: "off" });
  assert.equal(await disabled.run(), "review_required"); assert.equal(disabled.counts().poolGets, 0); pass("management off blocks registration");
  const observe = fake({ mode: "observe" }); assert.equal(await observe.run(), "ready");
  assert.equal(observe.counts().locks, 0); assert.equal(observe.counts().attempts, 0); assert.equal(observe.counts().records, null);
  pass("observation reads only");
  const clean = fake(); assert.equal(await clean.run(), "registered");
  assert.equal(clean.counts().records, currentScheduleFingerprint(deal, 123)); assert.equal(clean.counts().locks, 1);
  assert.equal(clean.counts().writes, 1); assert.equal(clean.counts().reads, 3); pass("verified single locked insertion");
  const replay = fake({ existing: clean.counts().records ?? "" }); assert.equal(await replay.run(), "review_required");
  assert.equal(replay.counts().attempts, 0); pass("existing registry never overwritten");
  const cases: Array<[string, Setup]> = [
    ["wrong original inquiry", { fields: { [WEB]: "other" } }],
    ["wrong original contact", { fields: { contactIds: [999] } }],
    ["wrong planned total", { fields: { [TOTAL]: "1|PLN" } }],
    ["wrong CRM inquiry", { deal: { [LOCAL]: "other" } }],
    ["wrong CRM local linkage", { deal: { [WEB]: "" } }],
    ["CRM not synced", { deal: { [SYNC]: "41" } }],
    ["local inquiry not synced", { local: { bitrix24_sync_status: "processing" } }],
    ["wrong local deal", { local: { bitrix24_deal_id: 999 } }],
    ["wrong local contact", { local: { bitrix24_contact_id: 999 } }],
    ["manual opportunity", { deal: { IS_MANUAL_OPPORTUNITY: "Y" } }],
    ["paid", { deal: { [F.paidAmount]: "1|PLN" } }],
    ["signed", { deal: { [F.contractDate]: "2026-12-17" } }],
    ["document", { deal: { [DOC[0]]: "document" } }],
    ["changed stage", { deal: { STAGE_ID: "OTHER" } }],
    ["changed total", { deal: { OPPORTUNITY: "101.01" } }],
    ["changed amount", { deal: { [F.advanceAmount]: "31|PLN" } }],
    ["incorrect product sum", { products: [{ ...product, price: "1" }] }],
    ["empty products", { products: [] }],
    ["same total but products changed before insert", { secondProducts: [{ ...product, productId: 2 }] }],
    ["edit timestamp changed before insert", { secondDeal: { DATE_MODIFY: "changed" } }],
    ["lock failure", { lockFailure: true }],
    ["database unavailable", { dbFailure: true }],
  ];
  for (const [name, setup] of cases) {
    const x = fake(setup);
    assert.equal(await x.run(), "review_required", name); assert.equal(x.counts().attempts, 0, name);
    assert.equal(x.counts().records, null, name); pass(name);
  }
  for (const [name, setup] of [
    ["conflicting insert", { insertConflict: true }], ["registry readback failure", { readbackFailure: true }],
    ["CRM changed after insert", { thirdDeal: { [DOC[1]]: "new-document" } }],
    ["products changed after insert", { thirdProducts: [{ ...product, productId: 2 }] }],
    ["commit failure never retried", { commitFailure: true }],
  ] as Array<[string, Setup]>) {
    const x = fake(setup);
    assert.equal(await x.run(), "review_required", name); assert.equal(x.counts().attempts, 1, name);
    assert.equal(x.counts().records, null, name); pass(name);
  }
  console.log("CREATED INQUIRY PAYMENT REGISTRATION PASS: " + count);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
