import { evaluatePaymentScheduleSync as evaluate, PAYMENT_SCHEDULE_FIELDS as fields, type PaymentScheduleSyncInput } from "../src/lib/payment-schedule-sync-policy";

const base: PaymentScheduleSyncInput = {
  dealId: 177, totalGross: 32926.72, currency: "PLN", stageId: "MG_MEASDONE",
  contractDate: null, paidAmount: "0.00|PLN", projectPaid: "0", manualOpportunity: "N",
  advancePercent: 30, advanceAmount: "10202.02|PLN", stage2Amount: "17003.36|PLN",
  stage3Amount: "6801.34|PLN", remainingAmount: "23804.70|PLN",
  stages: [
    { statusId: "MG_NEW", name: "Nowe zapytanie", sort: 100, semantics: "" },
    { statusId: "MG_MEASDONE", name: "Pomiar wykonany", sort: 900, semantics: "P" },
    { statusId: "MG_CONTRACT", name: "Proforma / umowa wyslana", sort: 1200, semantics: "" },
    { statusId: "WON", name: "Won", sort: 1500, semantics: "S" },
    { statusId: "LOST", name: "Lost", sort: 1900, semantics: "F" },
    { statusId: "UNKNOWN", name: "Unknown", sort: 2000, semantics: "?" },
  ],
};
let count = 0;
function check(condition: unknown, name: string) {
  if (!condition) throw new Error(`FAIL: ${name}`);
  count++; console.log(`PASS: ${name}`);
}
function decision(overrides: Partial<PaymentScheduleSyncInput> = {}) {
  return evaluate({ ...base, ...overrides });
}
function skip(name: string, overrides: Partial<PaymentScheduleSyncInput>, action: string) {
  const result = decision(overrides);
  check(result.action === action && Object.keys(result.fieldsToUpdate).length === 0, name);
}
const result = decision();
check(result.action === "needs_update", "measurement stage eligible");
check(decision({ stageId: "MG_NEW" }).action === "needs_update", "new deal eligible");
check(result.fieldsToUpdate[fields.advanceAmount] === "9878.02|PLN", "advance 30 percent");
check(result.fieldsToUpdate[fields.stage2Amount] === "16463.36|PLN", "stage 2 50 percent");
check(result.fieldsToUpdate[fields.stage3Amount] === "6585.34|PLN", "stage 3 residual");
check(result.fieldsToUpdate[fields.remainingAmount] === "23048.70|PLN", "planned remaining 70 percent");
check(Object.keys(result.fieldsToUpdate).length === 5 && !(fields.paidAmount in result.fieldsToUpdate) && !(fields.projectPaid in result.fieldsToUpdate), "write allowlist excludes actual payments and balance");
const correct = { advanceAmount: "9878.02|PLN", stage2Amount: "16463.36|PLN", stage3Amount: "6585.34|PLN", remainingAmount: "23048.70|PLN" };
skip("idempotent", correct, "up_to_date");
check(decision({ ...correct, remainingAmount: "0|PLN" }).action === "needs_update", "remaining alone repaired");
check(decision({ ...correct, advanceAmount: "9878.02|EUR" }).action === "needs_update", "currency mismatch repaired");
skip("contract date", { contractDate: "2026-12-15" }, "frozen_by_contract_date");
skip("won", { stageId: "WON" }, "closed_stage");
skip("lost", { stageId: "LOST" }, "closed_stage");
skip("unknown semantics", { stageId: "UNKNOWN" }, "unknown_stage_semantics");
skip("paid amount", { paidAmount: "100|PLN" }, "frozen_by_payment");
skip("negative payment requires review", { paidAmount: "-1|PLN" }, "frozen_by_payment");
skip("paid project", { projectPaid: "Y" }, "frozen_by_paid_project");
skip("invalid payment", { paidAmount: "junk" }, "invalid_payment_data");
skip("payment currency mismatch", { paidAmount: "0|EUR" }, "invalid_payment_data");
skip("unknown project flag", { projectPaid: "?" }, "invalid_payment_data");
skip("missing paid field", { paidAmount: undefined }, "missing_safety_data");
skip("missing contract field", { contractDate: undefined }, "missing_safety_data");
skip("missing project flag", { projectPaid: undefined }, "missing_safety_data");
skip("missing planned remaining field", { remainingAmount: undefined }, "missing_safety_data");
skip("missing manual flag", { manualOpportunity: undefined }, "missing_safety_data");
skip("manual value", { manualOpportunity: "Y" }, "manual_opportunity");
skip("unknown manual flag", { manualOpportunity: "?" }, "manual_opportunity");
skip("zero total no destructive clearing", { totalGross: 0 }, "zero_total");
for (const gross of [0.01, 100.01, 1234.56, 34006.72, 32926.72, 50000.99]) {
  const e = decision({ totalGross: gross }).expected;
  check(Math.round(e.advanceAmount * 100) + Math.round(e.stage2Amount * 100) + Math.round(e.stage3Amount * 100) === Math.round(gross * 100), `sum in cents ${gross}`);
}
console.log(`PAYMENT POLICY PASS: ${count}`);
