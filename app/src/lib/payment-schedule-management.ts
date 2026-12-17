import { createHash } from "node:crypto";
import { PAYMENT_SCHEDULE_FIELDS as F, type PaymentScheduleSyncDecision } from "./payment-schedule-sync-policy";

export interface PaymentScheduleManagement {
  read(dealId: number): Promise<string | null>;
  assertWritable(): void;
  replace(dealId: number, previous: string | null, next: string): Promise<void>;
}
type Query = (sql: string, values: (string | number)[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
const HASH = /^[a-f0-9]{64}$/;
function validDealId(dealId: number): boolean {
  return Number.isSafeInteger(dealId) && dealId > 0 && dealId <= 2147483647;
}
function fingerprint(dealId: number, cents: number[]): string | null {
  if (!validDealId(dealId) || cents.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
  return createHash("sha256").update(JSON.stringify(["MGPS-management-v1", dealId, "PLN", 30, ...cents])).digest("hex");
}
function moneyCents(raw: unknown): number | null {
  // A registered schedule is valid only when amounts are exact PLN money values.
  if (typeof raw !== "string") return null;
  const match = /^(\d+)(?:[.,](\d{1,2}))?\|PLN$/.exec(raw);
  if (!match) return null;
  const cents = BigInt(match[1]) * BigInt(100) + BigInt((match[2] ?? "").padEnd(2, "0"));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

export function currentScheduleFingerprint(deal: Record<string, unknown>, dealId: number): string | null {
  if (String(deal.ID ?? deal.id) !== String(dealId) || String(deal.CURRENCY_ID ?? deal.currencyId) !== "PLN") return null;
  const percent = deal[F.advancePercent];
  if (percent !== 30 && (typeof percent !== "string" || !/^30(?:[.,]0{1,2})?$/.test(percent))) return null;
  const values = [F.advanceAmount, F.stage2Amount, F.stage3Amount, F.remainingAmount].map(key => moneyCents(deal[key]));
  if (values.some(value => value === null)) return null;
  return fingerprint(dealId, values as number[]);
}
export function expectedScheduleFingerprint(decision: PaymentScheduleSyncDecision): string | null {
  if (decision.currency !== "PLN" || decision.expected.advancePercent !== 30) return null;
  return fingerprint(decision.dealId, [decision.expected.advanceAmount, decision.expected.stage2Amount,
    decision.expected.stage3Amount, decision.expected.remainingAmount].map(value => Math.round(value * 100)));
}

export function paymentScheduleManagementEnabled(value: string | undefined): boolean {
  if (!value || value === "off") return false;
  if (value === "enabled") return true;
  throw new Error("PAYMENT_MANAGEMENT_INVALID_MODE");
}

// All writers must hold the same deal advisory lock and use its transaction.
export function createPaymentScheduleManagement(
  portalHost: string, readQuery: Query, writeQuery?: Query,
): PaymentScheduleManagement {
  if (!/^[a-z0-9.-]+$/.test(portalHost)) throw new Error("PAYMENT_MANAGEMENT_INVALID_HOST");
  return {
    async read(dealId) {
      if (!validDealId(dealId)) throw new Error("PAYMENT_MANAGEMENT_INVALID_ID");
      const result = await readQuery(
        "SELECT schedule_fingerprint FROM public.moonglass_payment_schedule_management WHERE portal_host = $1 AND deal_id = $2",
        [portalHost, dealId],
      );
      if (result.rows.length === 0) return null;
      const hash = result.rows[0]?.schedule_fingerprint;
      if (result.rows.length !== 1 || typeof hash !== "string" || !HASH.test(hash)) throw new Error("PAYMENT_MANAGEMENT_INVALID_RECORD");
      return hash;
    },
    assertWritable() {
      if (!writeQuery) throw new Error("PAYMENT_MANAGEMENT_WRITE_NOT_ALLOWED");
    },
    async replace(dealId, previous, next) {
      if (!writeQuery || !validDealId(dealId) || !HASH.test(next) || (previous !== null && !HASH.test(previous))) {
        throw new Error("PAYMENT_MANAGEMENT_WRITE_NOT_ALLOWED");
      }
      const result = previous === null
        ? await writeQuery(
            "INSERT INTO public.moonglass_payment_schedule_management (portal_host, deal_id, schedule_fingerprint) VALUES ($1, $2, $3) ON CONFLICT (portal_host, deal_id) DO NOTHING",
            [portalHost, dealId, next],
          )
        : await writeQuery(
            "UPDATE public.moonglass_payment_schedule_management SET schedule_fingerprint = $3, updated_at = now() WHERE portal_host = $1 AND deal_id = $2 AND schedule_fingerprint = $4",
            [portalHost, dealId, next, previous],
          );
      if (result.rowCount !== 1) throw new Error("PAYMENT_MANAGEMENT_RECORD_CHANGED");
    },
  };
}
