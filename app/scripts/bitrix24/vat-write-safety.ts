import type { Bitrix24PaymentScheduleSyncResult } from "../../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";

import { expectedScheduleFingerprint, type PaymentScheduleManagement } from "../../src/lib/payment-schedule-management";

// Keep one registered baseline for the entire VAT operation. No adoption, even
// if an unrelated writer deletes or replaces the registry entry mid-operation.
export async function pinVatManagement(
  registry: PaymentScheduleManagement, dealId: number,
): Promise<PaymentScheduleManagement> {
  const baseline = await registry.read(dealId);
  if (!baseline) throw new Error("VAT_MANAGED_SCHEDULE_REQUIRED");
  registry.assertWritable();
  let pinned = baseline;
  let replaced = false;
  return {
    async read(id) {
      if (id !== dealId) throw new Error("VAT_MANAGEMENT_WRONG_DEAL");
      const fingerprint = await registry.read(id);
      if (fingerprint !== pinned) throw new Error("VAT_MANAGEMENT_RECORD_CHANGED");
      return fingerprint;
    },
    assertWritable() { registry.assertWritable(); },
    async replace(id, previous, next) {
      if (id !== dealId || previous !== pinned || replaced) {
        throw new Error("VAT_MANAGEMENT_REPLACEMENT_FORBIDDEN");
      }
      await registry.replace(id, pinned, next);
      pinned = next;
      replaced = true;
    },
  };
}

export interface VatRowSnapshot {
  id: number;
  ownerId: number;
  ownerType: string;
  productId: string;
  productName: string;
  quantity: number;
  gross: number;
  net: number;
  vat: number | null;
  taxIncluded: string;
  discountRate: number;
  discountSum: number;
  discountTypeId: string;
  measureCode: string;
  sort: string;
  storeId: string;
  xmlId: string;
}

export interface VatWriteState {
  rows: VatRowSnapshot[];
  payment: Bitrix24PaymentScheduleSyncResult;
  metadata: Record<string, string>;
  registryFingerprint: string | null;
  scheduleFingerprint: string | null;
}

export interface VatWritePlan {
  dealId: number;
  currency: string;
  originalGross: number;
  newGross: number;
  originalRows: VatRowSnapshot[];
  targetRows: VatRowSnapshot[];
  originalMetadata: Record<string, string>;
  targetMetadata: Record<string, string>;
}

interface VatWriteOperations {
  read(): Promise<VatWriteState>;
  beforeWrite(baselineFingerprint: string): void;
  writeRow(row: VatRowSnapshot): Promise<void>;
  writeMetadata(): Promise<void>;
  syncPayment(expected: {
    totalGross: number; currency: string; categoryId: number; stageId: string;
  }): Promise<Bitrix24PaymentScheduleSyncResult>;
}

export function sameMoney(left: number, right: number): boolean {
  return Number.isFinite(left) && Number.isFinite(right) &&
    Math.round(left * 100) === Math.round(right * 100);
}

function rowSignature(rows: VatRowSnapshot[]): string {
  return JSON.stringify([...rows].sort((a, b) => a.id - b.id));
}

function metadataSignature(fields: Record<string, string>): string {
  return JSON.stringify(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
}

function assertEligible(payment: Bitrix24PaymentScheduleSyncResult, dealId: number) {
  const decision = payment.decision;
  if (payment.dealId !== dealId || payment.skippedOutsideSalesPipeline ||
      payment.skippedChangedBeforeWrite || !decision ||
      payment.webhookSafety !== "ready" || payment.managedSchedule !== true ||
      !["needs_update", "up_to_date"].includes(decision.action)) {
    const reason = payment.webhookSafety && payment.webhookSafety !== "ready"
      ? payment.webhookSafety : payment.managedSchedule !== true
        ? "unregistered_or_unverified" : decision?.action ?? "outside_sales_or_changed";
    throw new Error("VAT_WRITE_BLOCKED: " + reason);
  }
  return decision;
}

function total(rows: VatRowSnapshot[]): number {
  return rows.reduce((amount, row) => amount + Math.round(row.gross * row.quantity * 100), 0) / 100;
}

export async function runVerifiedVatWrite(plan: VatWritePlan, ops: VatWriteOperations): Promise<void> {
  const ids = plan.originalRows.map(row => row.id);
  if (!ids.length || new Set(ids).size !== ids.length ||
      ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      plan.targetRows.length !== ids.length ||
      plan.originalRows.some((row, i) => row.id !== plan.targetRows[i].id ||
        row.ownerId !== plan.dealId || row.ownerType !== "D" ||
        rowSignature([{ ...row, gross: plan.targetRows[i].gross, vat: plan.targetRows[i].vat }]) !==
          rowSignature([plan.targetRows[i]])) ||
      !sameMoney(total(plan.originalRows), plan.originalGross) ||
      !sameMoney(total(plan.targetRows), plan.newGross) || plan.newGross <= 0) {
    throw new Error("VAT_INVALID_PLAN");
  }

  let rows = [...plan.originalRows];
  let metadata = plan.originalMetadata;
  const initial = await ops.read();
  const baseline = assertEligible(initial.payment, plan.dealId);
  const baselineFingerprint = expectedScheduleFingerprint(baseline);
  if (baseline.action !== "up_to_date" || !baselineFingerprint ||
      initial.registryFingerprint !== baselineFingerprint ||
      initial.scheduleFingerprint !== baselineFingerprint) {
    throw new Error("VAT_MANAGED_BASELINE_UNVERIFIED");
  }
  let expectedFingerprint = baselineFingerprint;
  const categoryId = initial.payment.categoryId;
  const stageId = baseline.stage.statusId;

  function assertState(state: VatWriteState): void {
    const decision = assertEligible(state.payment, plan.dealId);
    if (state.payment.categoryId !== categoryId ||
        decision.stage.statusId !== stageId ||
        decision.currency !== plan.currency ||
        !sameMoney(decision.totalGross, total(rows)) ||
        state.registryFingerprint !== expectedFingerprint ||
        state.scheduleFingerprint !== expectedFingerprint ||
        rowSignature(state.rows) !== rowSignature(rows) ||
        metadataSignature(state.metadata) !== metadataSignature(metadata)) {
      throw new Error("VAT_STATE_CHANGED_OR_UNVERIFIED");
    }
  }

  assertState(initial);
  ops.beforeWrite(baselineFingerprint); // Durable pending report must exist before any CRM mutation.
  for (let i = 0; i < rows.length; i++) {
    const target = plan.targetRows[i];
    if (rowSignature([rows[i]]) === rowSignature([target])) continue;
    assertState(await ops.read());
    await ops.writeRow(target);
    rows = rows.map((row, j) => j === i ? target : row);
    assertState(await ops.read()); // Fail closed; do not retry an uncertain write.
  }
  assertState(await ops.read());
  await ops.writeMetadata();
  metadata = plan.targetMetadata;
  assertState(await ops.read());

  const result = await ops.syncPayment({
    totalGross: plan.newGross, currency: plan.currency, categoryId, stageId,
  });
  const decision = assertEligible(result, plan.dealId);
  if (result.categoryId !== categoryId || decision.stage.statusId !== stageId ||
      decision.currency !== plan.currency || !sameMoney(decision.totalGross, plan.newGross) ||
      (decision.action !== "up_to_date" && !result.applied)) {
    throw new Error("VAT_PAYMENT_WRITE_UNVERIFIED");
  }
  const targetFingerprint = expectedScheduleFingerprint(decision);
  if (!targetFingerprint) throw new Error("VAT_MANAGED_TARGET_UNVERIFIED");
  expectedFingerprint = targetFingerprint;
  const final = await ops.read();
  assertState(final);
  if (final.payment.decision?.action !== "up_to_date") {
    throw new Error("VAT_PAYMENT_READBACK_MISMATCH");
  }
}
