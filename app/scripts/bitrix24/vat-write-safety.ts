import type { Bitrix24PaymentScheduleSyncResult } from "../../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";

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
  beforeWrite(): void;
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
      !["needs_update", "up_to_date"].includes(decision.action)) {
    throw new Error("VAT_WRITE_BLOCKED: " + (decision?.action ?? "outside_sales_or_changed"));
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
  const categoryId = initial.payment.categoryId;
  const stageId = baseline.stage.statusId;

  function assertState(state: VatWriteState): void {
    const decision = assertEligible(state.payment, plan.dealId);
    if (state.payment.categoryId !== categoryId ||
        decision.stage.statusId !== stageId ||
        decision.currency !== plan.currency ||
        !sameMoney(decision.totalGross, total(rows)) ||
        rowSignature(state.rows) !== rowSignature(rows) ||
        metadataSignature(state.metadata) !== metadataSignature(metadata)) {
      throw new Error("VAT_STATE_CHANGED_OR_UNVERIFIED");
    }
  }

  assertState(initial);
  ops.beforeWrite(); // Durable pending report must exist before any CRM mutation.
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
  const final = await ops.read();
  assertState(final);
  if (final.payment.decision?.action !== "up_to_date") {
    throw new Error("VAT_PAYMENT_READBACK_MISMATCH");
  }
}
