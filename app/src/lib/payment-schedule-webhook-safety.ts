import { createHash } from "node:crypto";
import { PAYMENT_SCHEDULE_FIELDS as F, type PaymentScheduleSyncDecision } from "./payment-schedule-sync-policy";

type Row = Record<string, unknown>;
export type WebhookSafetyStatus =
  | "ready" | "stage_review_required" | "document_review_required"
  | "existing_schedule_review_required" | "deal_data_review_required"
  | "product_data_review_required" | "product_total_mismatch"
  | "product_read_failed" | "products_changed_before_write"
  | "managed_schedule_changed" | "management_unavailable";

export const WEBHOOK_DOCUMENT_FIELDS = [
  "UF_CRM_DEAL_MG_OFFER_NUMBER",
  "UF_CRM_DEAL_MG_CONTRACT_NUMBER",
] as const;
const EARLY_STAGES = new Set([
  "Nowe zapytanie", "Oczekiwanie na zdjęcia", "Zakwalifikowany",
  "Pomiar do umówienia", "Pomiar wykonany",
]);
const AMOUNT_FIELDS = [F.advanceAmount, F.stage2Amount, F.stage3Amount, F.remainingAmount] as const;
const blank = (value: unknown) => value === null || value === "";

export function checkWebhookDeal(
  deal: Row, decision: PaymentScheduleSyncDecision, allowRegisteredSchedule = false,
): WebhookSafetyStatus {
  // Restrict phase 4a to the stages already verified by the controlled batch.
  if (!EARLY_STAGES.has(decision.stage.name)) return "stage_review_required";
  if (WEBHOOK_DOCUMENT_FIELDS.some(key => !Object.hasOwn(deal, key) || !blank(deal[key]))) {
    return "document_review_required";
  }
  if (String(deal.ID ?? deal.id) !== String(decision.dealId) ||
      typeof deal.DATE_MODIFY !== "string" || !deal.DATE_MODIFY.trim() ||
      decision.currency !== "PLN" || !Number.isSafeInteger(Math.round(decision.totalGross * 100))) {
    return "deal_data_review_required";
  }
  // Existing mismatched schedules need a separate managed-schedule policy.
  // Never treat malformed amounts parsed as null as proof that a field is empty.
  if (!allowRegisteredSchedule && decision.action === "needs_update" &&
      (AMOUNT_FIELDS.some(field => !Object.hasOwn(deal, field) || !blank(deal[field])) ||
       !Object.hasOwn(deal, F.advancePercent) ||
       !(blank(deal[F.advancePercent]) || deal[F.advancePercent] === 30 || deal[F.advancePercent] === "30"))) {
    return "existing_schedule_review_required";
  }
  return "ready";
}

function obj(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_PRODUCT_OBJECT");
  return value as Row;
}
function decimalParts(value: unknown, signed = false): { units: bigint; scale: bigint } {
  const raw = typeof value === "number" || typeof value === "string" ? String(value).trim().replace(",", ".") : "";
  const pattern = signed ? /^([+-]?)(\d{1,15})(?:\.(\d{1,12}))?$/ : /^()(\d{1,15})(?:\.(\d{1,12}))?$/;
  const match = pattern.exec(raw);
  if (!match) throw new Error("INVALID_PRODUCT_DECIMAL");
  const fraction = match[3] ?? "";
  return { units: BigInt(match[2] + fraction) * BigInt(match[1] === "-" ? -1 : 1), scale: BigInt("1" + "0".repeat(fraction.length)) };
}
function positiveInteger(value: unknown): number {
  if ((typeof value !== "number" && typeof value !== "string") || !/^\d+$/.test(String(value))) throw new Error("INVALID_PRODUCT_IDENTITY");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("INVALID_PRODUCT_IDENTITY");
  return n;
}
export type WebhookProductCheck =
  | { status: "ready"; fingerprint: string }
  | { status: "product_data_review_required" | "product_total_mismatch" };

export function checkWebhookProducts(envelope: unknown, deal: Row, decision: PaymentScheduleSyncDecision): WebhookProductCheck {
  try {
    const response = obj(envelope);
    const raw = obj(response.result).productRows;
    // The verified batch uses one complete page. Larger or incomplete deals fail closed.
    if (!Array.isArray(raw) || !raw.length || raw.length > 50 || response.next != null ||
        response.total == null || positiveInteger(response.total) !== raw.length) throw new Error("INCOMPLETE_PRODUCTS");
    const zero = BigInt(0), two = BigInt(2), hundred = BigInt(100);
    const expected = decimalParts(deal.OPPORTUNITY ?? deal.opportunity);
    if ((expected.units * hundred) % expected.scale !== zero ||
        !Number.isSafeInteger(Math.round(decision.totalGross * 100)) ||
        expected.units * hundred / expected.scale !== BigInt(Math.round(decision.totalGross * 100))) {
      return { status: "product_total_mismatch" };
    }
    let cents = zero;
    const ids = new Set<number>();
    const snapshot = [];
    for (const row of raw.map(obj)) {
      const id = positiveInteger(row.id);
      if (ids.has(id) || positiveInteger(row.ownerId) !== decision.dealId ||
          row.ownerType !== "D" || !["Y", "N"].includes(String(row.taxIncluded))) throw new Error("INVALID_PRODUCT_IDENTITY");
      ids.add(id);
      const rate = decimalParts(row.discountRate, true).units;
      const adjustment = decimalParts(row.discountSum, true).units;
      if ((rate > zero && adjustment < zero) || (rate < zero && adjustment > zero)) throw new Error("CONFLICTING_ADJUSTMENT");
      const gross = decimalParts(row.price), qty = decimalParts(row.quantity);
      if (qty.units <= zero) throw new Error("INVALID_QUANTITY");
      // Bitrix price already contains the adjustment and VAT. Round the full line.
      const numerator = gross.units * qty.units * hundred;
      const denominator = gross.scale * qty.scale;
      cents += (two * numerator + denominator) / (two * denominator);
      if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("INVALID_TOTAL");
      snapshot.push([id, row.productId, row.ownerId, row.ownerType, row.price, row.quantity, row.priceExclusive,
        row.taxRate, row.taxIncluded, row.discountRate, row.discountSum, row.discountTypeId]);
    }
    if (cents !== expected.units * hundred / expected.scale) return { status: "product_total_mismatch" };
    snapshot.sort((a, b) => Number(a[0]) - Number(b[0]));
    return { status: "ready", fingerprint: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") };
  } catch {
    return { status: "product_data_review_required" };
  }
}
