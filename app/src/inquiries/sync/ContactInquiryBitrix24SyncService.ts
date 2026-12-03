import type { InquiryQueuePolicy } from "./InquirySyncQueue";
import type { ContactInquiry } from "@/inquiries/repositories/ContactInquiryRepository";
import { Bitrix24Client } from "@/integrations/bitrix24/Bitrix24Client";
import { Bitrix24ContactService } from "@/integrations/bitrix24/Bitrix24ContactService";
import { getBitrix24Config, type Bitrix24Config } from "@/integrations/bitrix24/Bitrix24Config";
import { getEnumValueId, type Bitrix24RuntimeMetadata } from "@/integrations/bitrix24/Bitrix24RuntimeMetadataResolver";
import type { Bitrix24ItemAddResponse } from "@/integrations/bitrix24/Bitrix24Types";
import { ContactInquiryBitrix24SyncStore } from "./ContactInquiryBitrix24SyncStore";

type Client = Pick<Bitrix24Client, "call">;
type Fields = Bitrix24RuntimeMetadata["dealFields"];
const SOURCE = "MG_WEB_FORM";
const D = "UF_CRM_DEAL_MG_";
const C = "UF_CRM_CONTACT_MG_";
const REVIEW = "MANUAL_REVIEW_REQUIRED: ";
const TOPICS: Record<ContactInquiry["topic"], string> = {
  general: "Zapytanie ogólne", winter_garden: "Ogród zimowy",
  terrace_roof: "Zadaszenie tarasu", calculator: "Zapytanie o kalkulator", other: "Inne zapytanie",
};

export interface ContactInquirySyncResult {
  status: "skipped" | "busy" | "synced" | "failed";
  contactId?: number;
  dealId?: number;
  error?: string;
}

function positiveId(value: unknown): number {
  const id = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(REVIEW + "INVALID_CRM_ID");
  return id;
}

function enumId(fields: Fields, key: string, label: string): string | number {
  try { return getEnumValueId(fields, key, label); }
  catch { throw new Error(REVIEW + "CRM_ENUM_NOT_CONFIGURED"); }
}

function requireFields(fields: Fields, keys: string[]) {
  if (keys.some(key => !fields[key])) throw new Error(REVIEW + "CRM_FIELDS_NOT_CONFIGURED");
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"};
  return value.replace(/[&<>"']/g, ch => entities[ch] ?? ch);
}

export class ContactInquiryBitrix24SyncService {
  constructor(
    private readonly store = new ContactInquiryBitrix24SyncStore(),
    private readonly config: Bitrix24Config = getBitrix24Config(),
    private readonly client: Client = new Bitrix24Client(config)
  ) {}

  private async resolveMetadata() {
    // Deliberately independent of the calculator's globally cached source and catalog units.
    const [categories, sources, contacts, deals] = await Promise.all([
      this.client.call<{result?: {categories?: Array<{id: number | string; name: string}>}}>("crm.category.list", {entityTypeId: this.config.dealEntityTypeId}),
      this.client.call<{result?: Array<{STATUS_ID: string; NAME: string}>}>("crm.status.list", {filter: {ENTITY_ID: "SOURCE"}}),
      this.client.call<{result?: {fields?: Fields}}>("crm.item.fields", {entityTypeId: 3, useOriginalUfNames: "Y"}),
      this.client.call<{result?: {fields?: Fields}}>("crm.item.fields", {entityTypeId: this.config.dealEntityTypeId, useOriginalUfNames: "Y"}),
    ]);
    const pipeline = (categories.result?.categories ?? []).filter(c =>
      this.config.defaultCategoryId !== undefined ? Number(c.id) === this.config.defaultCategoryId : c.name === this.config.salesPipelineName);
    const source = (sources.result ?? []).filter(s => s.STATUS_ID === SOURCE && s.NAME === "Formularz kontaktowy");
    const categoryId = Number(pipeline[0]?.id);
    if (pipeline.length !== 1 || !Number.isSafeInteger(categoryId) || categoryId < 0 || source.length !== 1) {
      throw new Error(REVIEW + "CRM_PIPELINE_OR_SOURCE_NOT_CONFIGURED");
    }
    const stages = await this.client.call<{result?: Array<{STATUS_ID: string; NAME: string}>}>("crm.status.list", {
      filter: {ENTITY_ID: categoryId === 0 ? "DEAL_STAGE" : `DEAL_STAGE_${categoryId}`},
    });
    const stage = (stages.result ?? []).filter(s => this.config.defaultStageId ? s.STATUS_ID === this.config.defaultStageId : s.NAME === this.config.newInquiryStageName);
    if (stage.length !== 1 || !stage[0].STATUS_ID) throw new Error(REVIEW + "CRM_STAGE_NOT_CONFIGURED");
    return {categoryId, stageId: stage[0].STATUS_ID, contactFields: contacts.result?.fields ?? {}, dealFields: deals.result?.fields ?? {}};
  }

  private async assertNoExistingDeal(id: string): Promise<void> {
    const response = await this.client.call<{result?: Array<{ID: string | number}>}>("crm.deal.list", {
      filter: {["=" + D + "WEB_INQUIRY_ID"]: id}, select: ["ID", D + "WEB_INQUIRY_ID"],
    });
    if (!Array.isArray(response.result)) throw new Error(REVIEW + "DEAL_LOOKUP_UNVERIFIED");
    if (response.result.length) throw new Error(REVIEW + "EXISTING_DEAL_FOUND");
  }

  async syncInquiry(id: string, inputPolicy?: InquiryQueuePolicy): Promise<ContactInquirySyncResult> {
    if (process.env.CONTACT_INQUIRY_DATABASE_ENABLED !== "true" ||
        process.env.CONTACT_INQUIRY_BITRIX24_ENABLED !== "true" || !this.config.enabled) return {status: "skipped"};
    const claim = await this.store.claim(id, inputPolicy);
    if (!claim) return {status: "busy"};
    const { inquiry, attempt } = claim;
    let writeAttempted = false;
    let contactId: number | undefined;
    let dealId: number | undefined;
    const onWrite = () => { writeAttempted = true; };
    try {
      if (this.config.dealEntityTypeId !== 2) throw new Error(REVIEW + "UNSUPPORTED_DEAL_ENTITY_TYPE");
      const metadata = await this.resolveMetadata();
      const cf = metadata.contactFields;
      const df = metadata.dealFields;
      requireFields(cf, [C+"PREFERRED_CHANNEL", C+"RODO_SOURCE", C+"RODO_DATE", C+"MARKETING_CONSENT", C+"EXTERNAL_CONTACT_KEY"]);
      requireFields(df, [D+"WEB_INQUIRY_ID", D+"LOCAL_LEAD_ID", D+"SYNC_STATUS", D+"SYNCED_AT", D+"SYNC_ERROR"]);
      const contactKey = inquiry.customer.email.trim().toLowerCase();
      const [first, ...last] = inquiry.customer.name.trim().split(/\s+/);
      const contactFields: Record<string, unknown> = {
        NAME: first, LAST_NAME: last.join(" "), OPENED: "N", SOURCE_ID: SOURCE,
        COMMENTS: `Kontakt utworzony z zapytania ${inquiry.id}.`,
        ORIGINATOR_ID: "MOONGLASS", ORIGIN_ID: contactKey,
        EMAIL: [{VALUE: inquiry.customer.email, VALUE_TYPE: "WORK"}],
        ...(inquiry.customer.phone.trim() ? {PHONE: [{VALUE: inquiry.customer.phone, VALUE_TYPE: "WORK"}]} : {}),
        [C+"PREFERRED_CHANNEL"]: enumId(cf, C+"PREFERRED_CHANNEL", "E-mail"),
        [C+"RODO_SOURCE"]: enumId(cf, C+"RODO_SOURCE", "Formularz kontaktowy"),
        [C+"RODO_DATE"]: inquiry.receivedAt, [C+"MARKETING_CONSENT"]: "N", [C+"EXTERNAL_CONTACT_KEY"]: contactKey,
      };
      const title = TOPICS[inquiry.topic];
      if (!title) throw new Error(REVIEW + "INVALID_TOPIC");
      const fields: Record<string, unknown> = {
        title: `${title} — ${inquiry.customer.name}`, xmlId: inquiry.id, opened: false,
        categoryId: metadata.categoryId, stageId: metadata.stageId, sourceId: SOURCE,
        sourceDescription: "Formularz kontaktowy MoonGlass", currencyId: "PLN", opportunity: 0, isManualOpportunity: false,
        ...(this.config.assignedById !== undefined ? {assignedById: this.config.assignedById} : {}),
        comments: `Temat: ${escapeHtml(title)}<br>Wiadomość klienta:<br>${escapeHtml(inquiry.message).replace(/\r?\n/g, "<br>")}`,
        [D+"WEB_INQUIRY_ID"]: inquiry.id, [D+"LOCAL_LEAD_ID"]: inquiry.id,
        [D+"SYNC_STATUS"]: enumId(df, D+"SYNC_STATUS", "Zsynchronizowano"),
        [D+"SYNCED_AT"]: new Date().toISOString(), [D+"SYNC_ERROR"]: "",
      };
      // Map campaign data from the durable record, never the retry payload.
      const attribution = inquiry.attribution;
      if (attribution) {
        for (const key of ["utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm"] as const) {
          if (attribution[key]) fields[key] = attribution[key];
        }
        if (attribution.landingPage && df[D+"SOURCE_URL"]) {
          fields[D+"SOURCE_URL"] = attribution.landingPage;
        }
      }
      if (inquiry.topic === "winter_garden" || inquiry.topic === "terrace_roof") {
        fields[D+"PRODUCT_TYPE"] = enumId(df, D+"PRODUCT_TYPE", title);
      }
      await this.assertNoExistingDeal(inquiry.id);
      contactId = positiveId(await new Bitrix24ContactService(this.client).ensureContact(inquiry.customer, () => contactFields, onWrite));
      await this.assertNoExistingDeal(inquiry.id);
      onWrite();
      const response = await this.client.call<Bitrix24ItemAddResponse>("crm.item.add", {
        entityTypeId: 2, fields: {...fields, contactIds: [contactId]}, useOriginalUfNames: "Y",
      });
      dealId = positiveId(response.result?.item?.id);
      await this.store.markSuccess(inquiry.id, attempt, contactId, dealId);
      return {status: "synced", contactId, dealId};
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const contactGuard = /^(PROTECTED_|INVALID_PROTECTED_CONTACT_IDS|CONTACT_VERIFICATION_FAILED|E-mail i telefon klienta)/.test(message);
      const manual = writeAttempted || contactGuard || message.startsWith(REVIEW);
      // Do not store remote response bodies, personal data or webhook secrets.
      const code = manual ? REVIEW + (writeAttempted ? "CRM_WRITE_OR_FINALIZATION_UNCERTAIN" : "CRM_PREFLIGHT_BLOCKED") : "CRM_READ_FAILED";
      const retryAt = manual ? null : new Date(Date.now() + this.config.retryDelayMinutes * 60_000).toISOString();
      await this.store.markFailure(inquiry.id, attempt, code, retryAt);
      return {status: "failed", error: code, contactId, dealId};
    }
  }
}
