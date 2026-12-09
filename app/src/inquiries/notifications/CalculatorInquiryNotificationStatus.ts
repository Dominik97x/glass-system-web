import type { CalculatorInquiryNotificationResult } from "./CalculatorInquiryNotificationService";

export type CalculatorInquiryNotificationMode =
  | "disabled" | "console" | "resend" | "console_and_resend";

export type CalculatorInquiryNotificationOutcome =
  | { status: "sent"; error: null }
  | { status: "failed"; error: "CUSTOMER_EMAIL_NOT_CONFIRMED" | "INTERNAL_EMAIL_NOT_CONFIRMED" | "BOTH_EMAILS_NOT_CONFIRMED" };

export function getCalculatorInquiryNotificationMode(): CalculatorInquiryNotificationMode {
  const fallback = process.env.NODE_ENV === "production" ? "disabled" : "console";
  const mode = process.env.CALCULATOR_INQUIRY_NOTIFICATIONS ?? fallback;
  if (mode === "disabled" || mode === "console" || mode === "resend" || mode === "console_and_resend") {
    return mode;
  }
  throw new Error("Invalid CALCULATOR_INQUIRY_NOTIFICATIONS value");
}

export function isCalculatorInquiryEmailEnabled(mode: CalculatorInquiryNotificationMode): boolean {
  return mode === "resend" || mode === "console_and_resend";
}

export function resolveCalculatorInquiryNotificationOutcome(
  result: CalculatorInquiryNotificationResult
): CalculatorInquiryNotificationOutcome {
  if (result.internalEmailSent && result.customerEmailSent) return { status: "sent", error: null };
  if (result.internalEmailSent) return { status: "failed", error: "CUSTOMER_EMAIL_NOT_CONFIRMED" };
  if (result.customerEmailSent) return { status: "failed", error: "INTERNAL_EMAIL_NOT_CONFIRMED" };
  return { status: "failed", error: "BOTH_EMAILS_NOT_CONFIRMED" };
}
