import assert from "node:assert/strict";
import { runVerifiedVatWrite, type VatRowSnapshot, type VatWritePlan, type VatWriteState } from "./bitrix24/vat-write-safety";
import { evaluatePaymentScheduleSync } from "../src/lib/payment-schedule-sync-policy";

const stages = [{ statusId: "NEW", name: "Nowe zapytanie", sort: 100, semantics: "" }];
const row: VatRowSnapshot = {
  id: 1, ownerId: 209, ownerType: "D", productId: "100", productName: "Produkt",
  quantity: 1, gross: 108, net: 100, vat: 8, taxIncluded: "N",
  discountRate: 0, discountSum: 0, discountTypeId: "2", measureCode: "1",
  sort: "10", storeId: "", xmlId: "row-1",
};
const originalRows = [row, { ...row, id: 2, productName: "Montaż", xmlId: "row-2" }];
const plan: VatWritePlan = {
  dealId: 209, currency: "PLN", originalGross: 216, newGross: 246,
  originalRows, targetRows: originalRows.map(r => ({ ...r, gross: 123, vat: 23 })),
  originalMetadata: { vat: "8" }, targetMetadata: { vat: "23" },
};
type Fault = "paid" | "closed" | "outside" | "changed_total" | "readback_row" | "readback_meta" |
  "row_timeout" | "journal" | "pay_timeout" | "pay_wrong_total" | "final_payment" | "signed_after_row" |
  "row_added" | "row_identity" | "metadata_changed";
function fixture(fault?: Fault) {
  let rows = structuredClone(plan.originalRows);
  let metadata = { ...plan.originalMetadata };
  let paymentSynced = false;
  const calls: string[] = [];
  let rowWrites = 0;
  const read = async (): Promise<VatWriteState> => {
    const gross = rows.reduce((sum, r) => sum + r.gross * r.quantity, 0);
    const currentGross = fault === "changed_total" ? gross + 1 : gross;
    const decision = evaluatePaymentScheduleSync({
      dealId: 209, currency: "PLN", stageId: "NEW", stages: fault === "closed"
        ? [{ ...stages[0], semantics: "F" }] : stages,
      totalGross: currentGross,
      contractDate: fault === "signed_after_row" && rowWrites > 0 ? "2026-12-17" : "",
      paidAmount: fault === "paid" ? "1|PLN" : "", projectPaid: "0", manualOpportunity: "N",
      remainingAmount: paymentSynced && fault !== "final_payment" ? "172.20|PLN" : "",
      advancePercent: paymentSynced ? 30 : "",
      advanceAmount: paymentSynced ? "73.80|PLN" : "",
      stage2Amount: paymentSynced ? "123|PLN" : "",
      stage3Amount: paymentSynced ? "49.20|PLN" : "",
    });
    return { rows: structuredClone(rows), metadata: { ...metadata }, payment: {
      dealId: 209, applied: false, skippedOutsideSalesPipeline: fault === "outside",
      categoryId: 0, salesPipelineName: "sales", decision,
    }};
  };
  return {
    calls,
    ops: {
      read,
      beforeWrite: () => { calls.push("journal"); if (fault === "journal") throw new Error("journal"); },
      writeRow: async (target: VatRowSnapshot) => {
        calls.push("row:" + target.id); rowWrites++;
        if (fault === "row_timeout") throw new Error("timeout");
        rows = rows.map(r => r.id === target.id ? { ...target,
          ...(fault === "readback_row" ? { net: 99 } : {}),
          ...(fault === "row_identity" ? { id: 99 } : {}),
        } : r);
        if (fault === "row_added") rows.push({ ...row, id: 3 });
        if (fault === "metadata_changed") metadata.vat = "5";
      },
      writeMetadata: async () => { calls.push("meta"); if (fault !== "readback_meta") metadata = { ...plan.targetMetadata }; },
      syncPayment: async () => {
        calls.push("pay");
        if (fault === "pay_timeout") throw new Error("timeout");
        const result = (await read()).payment;
        paymentSynced = true;
        if (fault === "pay_wrong_total" && result.decision) result.decision.totalGross++;
        return { ...result, applied: true };
      },
    },
  };
}

async function main() {
  let passed = 0;
  const success = fixture();
  await runVerifiedVatWrite(plan, success.ops);
  assert.deepEqual(success.calls, ["journal", "row:1", "row:2", "meta", "pay"]);
  console.log("PASS: verified rows, metadata and payment"); passed++;
  const failures: [Fault, string[]][] = [
    ["paid", []], ["closed", []], ["outside", []], ["changed_total", []],
    ["journal", ["journal"]], ["row_timeout", ["journal", "row:1"]],
    ["readback_row", ["journal", "row:1"]], ["signed_after_row", ["journal", "row:1"]],
    ["row_added", ["journal", "row:1"]], ["row_identity", ["journal", "row:1"]],
    ["metadata_changed", ["journal", "row:1"]],
    ["readback_meta", ["journal", "row:1", "row:2", "meta"]],
    ["pay_timeout", ["journal", "row:1", "row:2", "meta", "pay"]],
    ["pay_wrong_total", ["journal", "row:1", "row:2", "meta", "pay"]],
    ["final_payment", ["journal", "row:1", "row:2", "meta", "pay"]],
  ];
  for (const [fault, expected] of failures) {
    const f = fixture(fault);
    await assert.rejects(runVerifiedVatWrite(plan, f.ops));
    assert.deepEqual(f.calls, expected);
    console.log("PASS: " + fault); passed++;
  }
  for (const invalid of [
    { ...plan, originalRows: [row, row] },
    { ...plan, newGross: 247 },
    { ...plan, targetRows: [{ ...plan.targetRows[0], net: 99 }, plan.targetRows[1]] },
    { ...plan, targetRows: [{ ...plan.targetRows[0], productName: "other" }, plan.targetRows[1]] },
  ]) {
    const f = fixture();
    await assert.rejects(runVerifiedVatWrite(invalid, f.ops), /VAT_INVALID_PLAN/);
    assert.deepEqual(f.calls, []);
    console.log("PASS: invalid plan blocked"); passed++;
  }
  console.log("VAT WRITE SAFETY PASS: " + passed);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
