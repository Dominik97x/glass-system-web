import type { Bitrix24Client } from "./Bitrix24Client";
import type { Bitrix24Config } from "./Bitrix24Config";
import {
  evaluatePaymentScheduleSync,
  PAYMENT_SCHEDULE_FIELDS,
  type DealStageSnapshot,
  type PaymentScheduleSyncDecision,
} from "../../lib/payment-schedule-sync-policy";

import {
  checkWebhookDeal, checkWebhookProducts, WEBHOOK_DOCUMENT_FIELDS, type WebhookSafetyStatus,
} from "../../lib/payment-schedule-webhook-safety";

import {
  currentScheduleFingerprint, expectedScheduleFingerprint, type PaymentScheduleManagement,
} from "../../lib/payment-schedule-management";

interface BitrixEnvelope<TResult> {
  result?: TResult;
}

interface Category {
  id?: number | string;
  name?: string;
}

interface Status {
  STATUS_ID?: string;
  NAME?: string;
  SORT?: number | string;
  SEMANTICS?: string;
}

export interface Bitrix24PaymentScheduleSyncResult {
  dealId: number;
  applied: boolean;
  skippedOutsideSalesPipeline: boolean;
  skippedChangedBeforeWrite?: boolean;
  salesPipelineName: string;
  categoryId: number;
  decision?: PaymentScheduleSyncDecision;
  webhookSafety?: WebhookSafetyStatus;
  managedSchedule?: boolean;
}

interface PaymentSyncOptions {
  apply: boolean;
  webhookSafety?: boolean;
  management?: PaymentScheduleManagement;
  expectedDeal?: { totalGross: number; currency: string; categoryId: number; stageId: string };
  assertWriteAllowed?: () => void;
}

// Serialize writes for the same deal within this Node process only.
const dealQueues = new Map<number, Promise<void>>();

export class Bitrix24PaymentScheduleSyncService {
  constructor(
    private readonly client: Bitrix24Client,
    private readonly config: Bitrix24Config
  ) {}

  async syncDeal(
    dealId: number,
    options: PaymentSyncOptions
  ): Promise<Bitrix24PaymentScheduleSyncResult> {
    if (!options.apply) return this.syncOnce(dealId, options);
    const previous = dealQueues.get(dealId) ?? Promise.resolve();
    const operation = previous.then(() => this.syncOnce(dealId, options));
    const tail = operation.then(() => undefined, () => undefined);
    dealQueues.set(dealId, tail);
    try { return await operation; }
    finally { if (dealQueues.get(dealId) === tail) dealQueues.delete(dealId); }
  }

  private async syncOnce(
    dealId: number, options: PaymentSyncOptions
  ): Promise<Bitrix24PaymentScheduleSyncResult> {
    if (options.management && !options.webhookSafety) throw new Error("PAYMENT_MANAGEMENT_REQUIRES_WEBHOOK_SAFETY");
    const deal = await this.getDeal(dealId);
    const categoryId = parseCategoryId(deal.CATEGORY_ID ?? deal.categoryId);
    const salesCategoryId = await this.resolveSalesCategoryId();

    if (categoryId !== salesCategoryId) {
      return {
        dealId,
        applied: false,
        skippedOutsideSalesPipeline: true,
        salesPipelineName: this.config.salesPipelineName,
        categoryId,
      };
    }

    const stages = await this.getStages(categoryId);
    const totalGross = parseNonNegativeMoney(
      deal.OPPORTUNITY ?? deal.opportunity,
      dealId
    );
    const currency = String(deal.CURRENCY_ID ?? deal.currencyId ?? "");
    const stageId = String(deal.STAGE_ID ?? deal.stageId ?? "");

    const decision = evaluatePaymentScheduleSync({
      dealId,
      totalGross,
      currency,
      stageId,
      contractDate: deal[PAYMENT_SCHEDULE_FIELDS.contractDate],
      paidAmount: deal[PAYMENT_SCHEDULE_FIELDS.paidAmount],
      projectPaid: deal[PAYMENT_SCHEDULE_FIELDS.projectPaid],
      manualOpportunity: deal.IS_MANUAL_OPPORTUNITY,
      remainingAmount: deal[PAYMENT_SCHEDULE_FIELDS.remainingAmount],
      advancePercent: deal[PAYMENT_SCHEDULE_FIELDS.advancePercent],
      advanceAmount: deal[PAYMENT_SCHEDULE_FIELDS.advanceAmount],
      stage2Amount: deal[PAYMENT_SCHEDULE_FIELDS.stage2Amount],
      stage3Amount: deal[PAYMENT_SCHEDULE_FIELDS.stage3Amount],
      stages,
    });

    const expected = options.expectedDeal;
    if (expected && (expected.categoryId !== categoryId ||
        expected.stageId !== stageId || expected.currency !== decision.currency ||
        expected.totalGross !== decision.totalGross)) {
      throw new Error("PAYMENT_EXPECTED_DEAL_CHANGED");
    }

    let webhookSafety: WebhookSafetyStatus | undefined;
    let productFingerprint: string | undefined;
    let registeredSchedule: string | null = null;
    let managedSchedule: boolean | undefined;
    if (options.webhookSafety && ["needs_update", "up_to_date"].includes(decision.action)) {
      webhookSafety = checkWebhookDeal(deal, decision, Boolean(options.management));
      if (webhookSafety === "ready" && options.management) {
        try {
          registeredSchedule = await options.management.read(dealId);
          managedSchedule = registeredSchedule !== null;
          if (registeredSchedule === null) {
            // Unregistered schedules are never adopted merely because they match 30/50/20.
            webhookSafety = checkWebhookDeal(deal, decision);
          } else if (currentScheduleFingerprint(deal, dealId) !== registeredSchedule) {
            managedSchedule = false;
            webhookSafety = "managed_schedule_changed";
          }
        } catch { webhookSafety = "management_unavailable"; }
      }
      if (webhookSafety === "ready") {
        try {
          const products = checkWebhookProducts(await this.getProductRows(dealId), deal, decision);
          webhookSafety = products.status;
          if (products.status === "ready") productFingerprint = products.fingerprint;
        } catch { webhookSafety = "product_read_failed"; }
      }
      if (webhookSafety !== "ready") {
        return {
          dealId, applied: false, skippedOutsideSalesPipeline: false,
          salesPipelineName: this.config.salesPipelineName, categoryId, decision, webhookSafety,
          ...(managedSchedule !== undefined ? { managedSchedule } : {}),
        };
      }
    }

    if (options.apply && decision.action === "needs_update") {
      if (options.webhookSafety) {
        if (!options.assertWriteAllowed) throw new Error("PAYMENT_WEBHOOK_LOCK_GUARD_MISSING");
        // Compare the entire product snapshot before the final deal reread.
        try {
          const products = checkWebhookProducts(await this.getProductRows(dealId), deal, decision);
          webhookSafety = products.status === "ready" && products.fingerprint !== productFingerprint
            ? "products_changed_before_write" : products.status;
        } catch { webhookSafety = "product_read_failed"; }
        if (webhookSafety !== "ready") {
          return {
            dealId, applied: false, skippedOutsideSalesPipeline: false,
            salesPipelineName: this.config.salesPipelineName, categoryId, decision, webhookSafety,
          };
        }
      }
      if (options.management) {
        options.management.assertWritable();
        if (await options.management.read(dealId) !== registeredSchedule) throw new Error("PAYMENT_MANAGEMENT_RECORD_CHANGED");
      }
      // Re-read immediately before writing. Bitrix has no atomic compare-and-set
      // here: this reduces, but does not eliminate, the race with external edits.
      const fresh = await this.getDeal(dealId);
      if (snapshot(deal, options.webhookSafety) !== snapshot(fresh, options.webhookSafety)) {
        return {
          dealId, applied: false, skippedOutsideSalesPipeline: false,
          skippedChangedBeforeWrite: true,
          salesPipelineName: this.config.salesPipelineName, categoryId,
        };
      }
      // Validate the fingerprint of the intended payload before any external write.
      const intendedFingerprint = options.management ? expectedScheduleFingerprint(decision) : null;
      if (options.management && !intendedFingerprint) throw new Error("PAYMENT_MANAGEMENT_INVALID_EXPECTED");
      options.assertWriteAllowed?.();
      await this.updateDeal(dealId, decision.fieldsToUpdate);
      // A successful API response is not proof that all fields were persisted.
      // Never replay the write when verification fails.
      try {
        const persisted = await this.getDeal(dealId);
        const verified = evaluatePaymentScheduleSync({
          dealId,
          totalGross: parseNonNegativeMoney(persisted.OPPORTUNITY ?? persisted.opportunity, dealId),
          currency: String(persisted.CURRENCY_ID ?? persisted.currencyId ?? ""),
          stageId: String(persisted.STAGE_ID ?? persisted.stageId ?? ""),
          contractDate: persisted[PAYMENT_SCHEDULE_FIELDS.contractDate],
          paidAmount: persisted[PAYMENT_SCHEDULE_FIELDS.paidAmount],
          projectPaid: persisted[PAYMENT_SCHEDULE_FIELDS.projectPaid],
          manualOpportunity: persisted.IS_MANUAL_OPPORTUNITY,
          remainingAmount: persisted[PAYMENT_SCHEDULE_FIELDS.remainingAmount],
          advancePercent: persisted[PAYMENT_SCHEDULE_FIELDS.advancePercent],
          advanceAmount: persisted[PAYMENT_SCHEDULE_FIELDS.advanceAmount],
          stage2Amount: persisted[PAYMENT_SCHEDULE_FIELDS.stage2Amount],
          stage3Amount: persisted[PAYMENT_SCHEDULE_FIELDS.stage3Amount],
          stages,
        });
        if (verified.action !== "up_to_date" ||
            verified.totalGross !== decision.totalGross ||
            verified.currency !== decision.currency ||
            verified.stage.statusId !== decision.stage.statusId ||
            parseCategoryId(persisted.CATEGORY_ID ?? persisted.categoryId) !== categoryId) {
          throw new Error("PAYMENT_VERIFICATION_MISMATCH");
        }
        if (options.webhookSafety) {
          const products = checkWebhookProducts(await this.getProductRows(dealId), persisted, verified);
          if (checkWebhookDeal(persisted, verified) !== "ready" ||
              products.status !== "ready" || products.fingerprint !== productFingerprint) {
            throw new Error("PAYMENT_VERIFICATION_MISMATCH");
          }
        }
        if (options.management) {
          if (!intendedFingerprint || currentScheduleFingerprint(persisted, dealId) !== intendedFingerprint) {
            throw new Error("PAYMENT_MANAGEMENT_READBACK_MISMATCH");
          }
          options.assertWriteAllowed?.();
          // The registry uses the same transaction as the advisory lock. If the
          // commit is lost, the previous fingerprint cannot authorize new values.
          await options.management.replace(dealId, registeredSchedule, intendedFingerprint);
          managedSchedule = true;
        }
      } catch {
        throw new Error("PAYMENT_WRITE_UNVERIFIED");
      }

      return {
        dealId,
        applied: true,
        skippedOutsideSalesPipeline: false,
        salesPipelineName: this.config.salesPipelineName,
        categoryId,
        decision,
        ...(webhookSafety ? { webhookSafety } : {}),
        ...(managedSchedule !== undefined ? { managedSchedule } : {}),
      };
    }

    return {
      dealId,
      applied: false,
      skippedOutsideSalesPipeline: false,
      salesPipelineName: this.config.salesPipelineName,
      categoryId,
      decision,
      ...(webhookSafety ? { webhookSafety } : {}),
      ...(managedSchedule !== undefined ? { managedSchedule } : {}),
    };
  }

  private async getProductRows(dealId: number): Promise<unknown> {
    return this.client.call<unknown>("crm.item.productrow.list", {
      filter: { "=ownerType": "D", "=ownerId": dealId },
      order: { id: "asc" }, start: 0,
    });
  }

  private async getDeal(dealId: number): Promise<Record<string, unknown>> {
    const response = await this.client.call<
      BitrixEnvelope<Record<string, unknown>>
    >("crm.deal.get", { id: dealId });

    if (!response.result) {
      throw new Error(`Bitrix24 nie zwrócił Deala #${dealId}.`);
    }

    return response.result;
  }

  private async resolveSalesCategoryId(): Promise<number> {
    const response = await this.client.call<
      BitrixEnvelope<{ categories?: Category[] }>
    >("crm.category.list", {
      entityTypeId: this.config.dealEntityTypeId,
    });

    const categories = response.result?.categories ?? [];
    const targets = categories.filter(
      (item) => item.name?.trim() === this.config.salesPipelineName.trim()
    );

    if (targets.length !== 1) {
      throw new Error(
        `Nie znaleziono lejka „${this.config.salesPipelineName}” w Bitrix24.`
      );
    }

    return parseCategoryId(targets[0].id);
  }

  private async getStages(categoryId: number): Promise<DealStageSnapshot[]> {
    const entityId =
      categoryId === 0 ? "DEAL_STAGE" : `DEAL_STAGE_${categoryId}`;

    const response = await this.client.call<BitrixEnvelope<Status[]>>(
      "crm.status.list",
      {
        filter: { ENTITY_ID: entityId },
      }
    );

    return (response.result ?? []).map((item) => ({
      statusId: String(item.STATUS_ID ?? ""),
      name: String(item.NAME ?? ""),
      sort: Number(item.SORT ?? 0),
      semantics: String(item.SEMANTICS ?? ""),
    }));
  }

  private async updateDeal(
    dealId: number,
    fields: Record<string, unknown>
  ): Promise<void> {
    const response = await this.client.call<BitrixEnvelope<boolean>>("crm.deal.update", {
      id: dealId,
      fields,
    });
    if (response.result !== true) throw new Error("Bitrix24 did not confirm deal update.");
  }
}

function parseCategoryId(value: unknown): number {
  if (value === null || value === undefined || value === "") throw new Error("Missing CATEGORY_ID.");
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Nieprawidłowe CATEGORY_ID: ${String(value)}`);
  }
  return parsed;
}

function parseNonNegativeMoney(value: unknown, dealId: number): number {
  const raw = String(value ?? "").replace(/\s/g, "").replace(",", ".");
  const parsed = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;

  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `Deal #${dealId} nie ma prawidłowej nieujemnej wartości OPPORTUNITY: ${String(
        value
      )}`
    );
  }

  return parsed;
}

function snapshot(deal: Record<string, unknown>, webhookSafety = false): string {
  return JSON.stringify([
    deal.CATEGORY_ID ?? deal.categoryId, deal.STAGE_ID ?? deal.stageId,
    deal.OPPORTUNITY ?? deal.opportunity, deal.CURRENCY_ID ?? deal.currencyId,
    deal.IS_MANUAL_OPPORTUNITY, deal.DATE_MODIFY,
    ...Object.values(PAYMENT_SCHEDULE_FIELDS).map((field) => deal[field]),
    ...(webhookSafety ? [deal.ID ?? deal.id, ...WEBHOOK_DOCUMENT_FIELDS.map(field => deal[field])] : []),
  ].map((value) => value === undefined ? { missing: true } : { value }));
}
