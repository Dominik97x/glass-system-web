import assert from "node:assert/strict";
import { pinVatManagement, runVerifiedVatWrite, type VatRowSnapshot, type VatWritePlan, type VatWriteState } from "./bitrix24/vat-write-safety";
import { expectedScheduleFingerprint } from "../src/lib/payment-schedule-management";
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
  "row_added" | "row_identity" | "metadata_changed" |
  "unregistered" | "registry_unavailable" | "manual_schedule" | "stale_baseline" |
  "manual_after_row" | "registry_after_row" | "document" | "stage" | "product_mismatch" |
  "registry_write_failed" | "registry_not_updated" | "registry_final_changed" | "payment_not_managed";
function fixture(fault?: Fault) {
  let rows = structuredClone(plan.originalRows);
  let metadata = { ...plan.originalMetadata };
  let paymentSynced = false;
  const calls: string[] = [];
  let rowWrites = 0;
  const baseline = evaluatePaymentScheduleSync({
    dealId: 209, currency: "PLN", stageId: "NEW", stages, totalGross: 216,
    paidAmount: "", projectPaid: "0", manualOpportunity: "N",
    advancePercent: 30, advanceAmount: "64.80|PLN", stage2Amount: "108|PLN",
    stage3Amount: "43.20|PLN", remainingAmount: "151.20|PLN",
  });
  const originalFingerprint = expectedScheduleFingerprint(baseline)!;
  let registryFingerprint: string | null = originalFingerprint;
  let scheduleFingerprint = originalFingerprint;
  const read = async (): Promise<VatWriteState> => {
    const gross = rows.reduce((sum, r) => sum + r.gross * r.quantity, 0);
    const currentGross = fault === "changed_total" ? gross + 1 : gross;
    if (fault === "registry_unavailable") throw new Error("database down");
    const useNewSchedule = paymentSynced && fault !== "final_payment";
    const manual = fault === "manual_schedule" || (fault === "manual_after_row" && rowWrites > 0);
    const stale = fault === "stale_baseline";
    const decision = evaluatePaymentScheduleSync({
      dealId: 209, currency: "PLN", stageId: "NEW", stages: fault === "closed"
        ? [{ ...stages[0], semantics: "F" }] : stages,
      totalGross: currentGross,
      contractDate: fault === "signed_after_row" && rowWrites > 0 ? "2026-12-17" : "",
      paidAmount: fault === "paid" ? "1|PLN" : "", projectPaid: "0", manualOpportunity: "N",
      remainingAmount: useNewSchedule ? "172.20|PLN" : "151.20|PLN",
      advancePercent: 30,
      advanceAmount: useNewSchedule ? "73.80|PLN" : manual || stale ? "64.81|PLN" : "64.80|PLN",
      stage2Amount: useNewSchedule ? "123|PLN" : "108|PLN",
      stage3Amount: useNewSchedule ? "49.20|PLN" : "43.20|PLN",
    });
    return { rows: structuredClone(rows), metadata: { ...metadata },
      registryFingerprint: fault === "unregistered" ? null :
        (fault === "registry_after_row" && rowWrites > 0) || (fault === "registry_final_changed" && paymentSynced) ? "f".repeat(64) : registryFingerprint,
      scheduleFingerprint: manual ? "e".repeat(64) : scheduleFingerprint,
      payment: {
      dealId: 209, applied: false, skippedOutsideSalesPipeline: fault === "outside",
      categoryId: 0, salesPipelineName: "sales", decision,
      webhookSafety: fault === "document" ? "document_review_required" : fault === "stage" ? "stage_review_required" :
        fault === "product_mismatch" ? "product_total_mismatch" : manual ? "managed_schedule_changed" : "ready",
      managedSchedule: fault !== "unregistered" && !manual,
    }};
  };
  return {
    calls,
    ops: {
      read,
      beforeWrite: (fingerprint: string) => { assert.equal(fingerprint, originalFingerprint); calls.push("journal"); if (fault === "journal") throw new Error("journal"); },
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
        if (!result.decision) throw new Error("missing decision");
        paymentSynced = true;
        scheduleFingerprint = expectedScheduleFingerprint(result.decision)!;
        if (fault === "registry_write_failed") throw new Error("registry CAS failed");
        if (fault !== "registry_not_updated") registryFingerprint = scheduleFingerprint;
        if (fault === "pay_wrong_total") result.decision.totalGross++;
        return { ...result, applied: true, managedSchedule: fault !== "payment_not_managed" };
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
    ["unregistered", []], ["registry_unavailable", []], ["manual_schedule", []], ["stale_baseline", []],
    ["document", []], ["stage", []], ["product_mismatch", []],
    ["manual_after_row", ["journal", "row:1"]], ["registry_after_row", ["journal", "row:1"]],
    ["registry_write_failed", ["journal", "row:1", "row:2", "meta", "pay"]],
    ["registry_not_updated", ["journal", "row:1", "row:2", "meta", "pay"]],
    ["registry_final_changed", ["journal", "row:1", "row:2", "meta", "pay"]],
    ["payment_not_managed", ["journal", "row:1", "row:2", "meta", "pay"]],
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
  const old = "a".repeat(64), next = "b".repeat(64);
  let hash: string | null = old;
  let replaces = 0;
  let writable = true;
  const registry = {
    read: async () => hash,
    assertWritable: () => { if (!writable) throw new Error("read only"); },
    replace: async (id: number, previous: string | null, target: string) => {
      assert.equal(id, 209); assert.equal(previous, hash); replaces++; hash = target;
    },
  };
  const managed = await pinVatManagement(registry, 209);
  assert.equal(await managed.read(209), old);
  await assert.rejects(managed.read(210), /WRONG_DEAL/);
  await assert.rejects(managed.replace(209, null, next), /REPLACEMENT_FORBIDDEN/);
  await assert.rejects(managed.replace(210, old, next), /REPLACEMENT_FORBIDDEN/);
  assert.equal(replaces, 0);
  console.log("PASS: pinned registry prevents adoption and wrong deal"); passed++;
  hash = null;
  await assert.rejects(managed.read(209), /RECORD_CHANGED/);
  await assert.rejects(pinVatManagement(registry, 209), /SCHEDULE_REQUIRED/);
  assert.equal(replaces, 0);
  console.log("PASS: deleted or missing registry"); passed++;
  hash = next;
  await assert.rejects(managed.read(209), /RECORD_CHANGED/);
  console.log("PASS: external registry replacement"); passed++;
  hash = old;
  await managed.replace(209, old, next);
  assert.equal(await managed.read(209), next);
  await assert.rejects(managed.replace(209, next, old), /REPLACEMENT_FORBIDDEN/);
  assert.equal(replaces, 1);
  console.log("PASS: one verified registry replacement"); passed++;
  writable = false;
  await assert.rejects(pinVatManagement(registry, 209), /read only/);
  console.log("PASS: read-only registry blocks VAT"); passed++;
  console.log("VAT WRITE SAFETY PASS: " + passed);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
