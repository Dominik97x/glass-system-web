import type { CalculatorInquiryNotificationService } from "./CalculatorInquiryNotificationService";
import { CompositeCalculatorInquiryNotificationService } from "./CompositeCalculatorInquiryNotificationService";
import { ConsoleCalculatorInquiryNotificationService } from "./ConsoleCalculatorInquiryNotificationService";
import { ResendCalculatorInquiryNotificationService } from "./ResendCalculatorInquiryNotificationService";

import { getCalculatorInquiryNotificationMode } from "./CalculatorInquiryNotificationStatus";

export function createCalculatorInquiryNotificationService(): CalculatorInquiryNotificationService {
  const mode = getCalculatorInquiryNotificationMode();

  if (mode === "disabled") {
    return new CompositeCalculatorInquiryNotificationService([]);
  }

  if (mode === "resend") {
    return new ResendCalculatorInquiryNotificationService();
  }

  if (mode === "console_and_resend") {
    return new CompositeCalculatorInquiryNotificationService([
      new ConsoleCalculatorInquiryNotificationService(),
      new ResendCalculatorInquiryNotificationService(),
    ]);
  }

  return new ConsoleCalculatorInquiryNotificationService();
}
