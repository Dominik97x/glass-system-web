import type { Pool, PoolClient } from "pg";
import { Bitrix24Client } from "../../integrations/bitrix24/Bitrix24Client";
import type { Bitrix24Config } from "../../integrations/bitrix24/Bitrix24Config";
import { Bitrix24PaymentScheduleSyncService } from "../../integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { runPaymentScheduleWithDealLock } from "../../lib/payment-schedule-deal-lock";
import { createPaymentScheduleManagement, currentScheduleFingerprint, expectedScheduleFingerprint, paymentScheduleManagementEnabled } from "../../lib/payment-schedule-management";
import { PAYMENT_SCHEDULE_FIELDS as F } from "../../lib/payment-schedule-sync-policy";
import { checkWebhookProducts, WEBHOOK_DOCUMENT_FIELDS as DOC } from "../../lib/payment-schedule-webhook-safety";

type Row = Record<string, unknown>;
type Database = Pool | PoolClient;
const WEB_ID = "UF_CRM_DEAL_MG_WEB_INQUIRY_ID";
const LOCAL_ID = "UF_CRM_DEAL_MG_LOCAL_LEAD_ID";
const TOTAL = "UF_CRM_DEAL_MG_SERVER_TOTAL_GROSS";
const SYNC_STATUS = "UF_CRM_DEAL_MG_SYNC_STATUS";
const REGISTRATION_MODE = "BITRIX24_PAYMENT_SCHEDULE_INQUIRY_REGISTRATION_MODE";

interface CreatedInquiry {
  inquiryId: string;
  contactId: number;
  dealId: number;
  // The actual fields passed to crm.item.add within this successful sync.
  fields: Row;
  syncedStatus: unknown;
}
interface Dependencies {
  client: Pick<Bitrix24Client, "call">;
  config: Bitrix24Config;
  getPool: () => Pool;
  env?: NodeJS.ProcessEnv;
}
type RegistrationResult = "off" | "ready" | "registered" | "review_required";
class RegistrationHold extends Error {}
function hold(code: string): never { throw new RegistrationHold(code); }
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) hold("INVALID_CRM_RESPONSE");
  return value as Row;
}
function positiveId(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}
function grossCents(raw: unknown): number {
  const match = typeof raw === "string" ? /^(\d+)(?:[.,](\d{1,2}))?\|PLN$/.exec(raw) : null;
  if (!match) hold("INVALID_PLANNED_TOTAL");
  const cents = BigInt(match[1]) * BigInt(100) + BigInt((match[2] ?? "").padEnd(2, "0"));
  if (cents <= BigInt(0) || cents > BigInt(Number.MAX_SAFE_INTEGER)) hold("INVALID_PLANNED_TOTAL");
  return Number(cents);
}

// The registration code cannot modify CRM, even if the reused sync service changes.
class RegistrationReadClient extends Bitrix24Client {
  deal?: Row;
  products?: unknown;
  constructor(config: Bitrix24Config, private readonly transport: Pick<Bitrix24Client, "call">, private readonly dealId: number) {
    super(config);
  }
  override async call<T>(method: string, payload: unknown): Promise<T> {
    if (!["crm.deal.get", "crm.category.list", "crm.status.list", "crm.item.productrow.list"].includes(method)) hold("CRM_WRITE_FORBIDDEN");
    if (method === "crm.deal.get" && object(payload).id !== this.dealId) hold("WRONG_DEAL");
    if (method === "crm.item.productrow.list") {
      const filter = object(object(payload).filter);
      if (filter["=ownerId"] !== this.dealId || filter["=ownerType"] !== "D") hold("WRONG_DEAL");
    }
    const result = await this.transport.call<T>(method, payload);
    if (method === "crm.deal.get") this.deal = object(object(result).result);
    if (method === "crm.item.productrow.list") this.products = result;
    return result;
  }
}
function plan(created: CreatedInquiry) {
  const { fields, inquiryId, contactId, dealId, syncedStatus } = created;
  if (!positiveId(dealId) || !positiveId(contactId) || !inquiryId ||
      fields[WEB_ID] !== inquiryId || fields[LOCAL_ID] !== inquiryId ||
      fields.xmlId !== inquiryId || fields.currencyId !== "PLN" ||
      fields.isManualOpportunity !== false ||
      !Array.isArray(fields.contactIds) || fields.contactIds.length !== 1 || fields.contactIds[0] !== contactId ||
      typeof fields.categoryId !== "number" || !Number.isSafeInteger(fields.categoryId) || fields.categoryId < 0 ||
      typeof fields.stageId !== "string" || !fields.stageId ||
      (typeof syncedStatus !== "number" && typeof syncedStatus !== "string") || !String(syncedStatus).trim()) {
    hold("INVALID_CREATION_PROOF");
  }
  const totalGross = grossCents(fields[TOTAL]) / 100;
  const fingerprint = currentScheduleFingerprint({ ...fields, ID: dealId, CURRENCY_ID: fields.currencyId }, dealId);
  if (!fingerprint) hold("INVALID_CREATED_SCHEDULE");
  return { totalGross, currency: "PLN", categoryId: fields.categoryId, stageId: fields.stageId, fingerprint };
}
async function assertLocalLink(db: Database, created: CreatedInquiry) {
  const result = await db.query(
    "SELECT bitrix24_sync_status, bitrix24_deal_id, bitrix24_contact_id FROM calculator_inquiries WHERE id = $1",
    [created.inquiryId],
  );
  const row = result.rows[0];
  if (result.rows.length !== 1 || row.bitrix24_sync_status !== "synced" ||
      String(row.bitrix24_deal_id) !== String(created.dealId) || String(row.bitrix24_contact_id) !== String(created.contactId)) {
    hold("LOCAL_INQUIRY_LINK_UNVERIFIED");
  }
}
async function inspect(created: CreatedInquiry, deps: Dependencies, expected: ReturnType<typeof plan>): Promise<string> {
  const client = new RegistrationReadClient(deps.config, deps.client, created.dealId);
  const x = await new Bitrix24PaymentScheduleSyncService(client, deps.config).syncDeal(created.dealId, {
    apply: false, webhookSafety: true, expectedDeal: expected,
  });
  const d = x.decision, deal = client.deal;
  if (x.applied || x.skippedOutsideSalesPipeline || x.webhookSafety !== "ready" || !d || !deal ||
      d.action !== "up_to_date" || d.frozen || d.stage.name !== deps.config.newInquiryStageName ||
      d.stage.name !== "Nowe zapytanie" || expectedScheduleFingerprint(d) !== expected.fingerprint ||
      currentScheduleFingerprint(deal, created.dealId) !== expected.fingerprint) hold("SCHEDULE_NOT_VERIFIED");
  if (deal[WEB_ID] !== created.inquiryId || deal[LOCAL_ID] !== created.inquiryId ||
      String(deal[SYNC_STATUS]) !== String(created.syncedStatus) ||
      grossCents(deal[TOTAL]) !== Math.round(expected.totalGross * 100)) hold("CRM_INQUIRY_LINK_UNVERIFIED");
  const productCheck = checkWebhookProducts(client.products, deal, d);
  if (productCheck.status !== "ready") hold("PRODUCTS_NOT_VERIFIED");
  return JSON.stringify([deal.ID, deal.CATEGORY_ID, deal.STAGE_ID, deal.CURRENCY_ID, deal.OPPORTUNITY,
    deal.DATE_MODIFY, deal.IS_MANUAL_OPPORTUNITY, deal[WEB_ID], deal[LOCAL_ID], deal[SYNC_STATUS], deal[TOTAL],
    ...Object.values(F).map(key => deal[key]), ...DOC.map(key => deal[key]), productCheck.fingerprint, expected.fingerprint]);
}

/**
 * Called only after a newly created inquiry was successfully stored as synced.
 * A registry problem never reopens the inquiry sync or retries CRM creation.
 * No general-purpose adoption endpoint; never writes any CRM fields.
 */
export async function registerCreatedInquiryPaymentSchedule(
  created: CreatedInquiry, deps: Dependencies,
): Promise<RegistrationResult> {
  const env = deps.env ?? process.env;
  const mode = env[REGISTRATION_MODE] || "off";
  if (mode === "off") return "off";
  let result: RegistrationResult = "review_required";
  let reason: string | undefined;
  try {
    if (mode !== "observe" && mode !== "enabled") hold("INVALID_REGISTRATION_MODE");
    if (!paymentScheduleManagementEnabled(env.BITRIX24_PAYMENT_SCHEDULE_MANAGEMENT_MODE)) hold("MANAGEMENT_DISABLED");
    if (!deps.config.enabled || deps.config.dealEntityTypeId !== 2 || deps.config.dealOwnerType !== "D") hold("INVALID_CRM_CONFIG");
    const host = new URL(deps.config.webhookUrl).hostname;
    const expected = plan(created);
    const apply = mode === "enabled";
    await runPaymentScheduleWithDealLock(deps.getPool, created.dealId, apply, async (guard, locked) => {
      if (apply && !locked) hold("LOCK_MISSING");
      const db = locked ?? deps.getPool();
      const registry = createPaymentScheduleManagement(host,
        (sql, values) => db.query(sql, values),
        apply && locked ? (sql, values) => { guard(); return locked.query(sql, values); } : undefined,
      );
      await assertLocalLink(db, created);
      if (await registry.read(created.dealId) !== null) hold("ALREADY_REGISTERED");
      const before = await inspect(created, deps, expected);
      const fresh = await inspect(created, deps, expected);
      if (before !== fresh) hold("CRM_SNAPSHOT_CHANGED");
      await assertLocalLink(db, created);
      if (!apply) return;
      guard();
      await registry.replace(created.dealId, null, expected.fingerprint);
      if (await registry.read(created.dealId) !== expected.fingerprint) hold("REGISTRY_READBACK_FAILED");
      if (await inspect(created, deps, expected) !== before) hold("CRM_SNAPSHOT_CHANGED_AFTER_INSERT");
      await assertLocalLink(db, created);
      guard();
    });
    result = apply ? "registered" : "ready";
  } catch (error) {
    // Never log arbitrary error messages, CRM contents or customer identifiers.
    reason = error instanceof RegistrationHold ? error.message : "REGISTRATION_UNVERIFIED";
  }
  console.info("[payment-schedule-inquiry-registration]", JSON.stringify({
    dealId: created.dealId, result, ...(reason ? { reason } : {}),
  }));
  return result;
}
