import type {
  CalculatorInquiryStatus,
  StoredCalculatorInquiryLead,
} from "@/domain/StoredCalculatorInquiryLead";

import type { CalculatorInquiryNotificationOutcome } from "../notifications/CalculatorInquiryNotificationStatus";

export interface CalculatorInquiryRepository {
  recordNotificationOutcome?(id: string, outcome: CalculatorInquiryNotificationOutcome): Promise<void>;
  save(lead: StoredCalculatorInquiryLead): Promise<void>;
  findAll(): Promise<StoredCalculatorInquiryLead[]>;
  findById(id: string): Promise<StoredCalculatorInquiryLead | null>;
  updateStatus(
    id: string,
    status: CalculatorInquiryStatus
  ): Promise<StoredCalculatorInquiryLead | null>;
}