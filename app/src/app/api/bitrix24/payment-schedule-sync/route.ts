import { Bitrix24Client } from "@/integrations/bitrix24/Bitrix24Client";
import { getBitrix24Config } from "@/integrations/bitrix24/Bitrix24Config";
import { Bitrix24PaymentScheduleSyncService } from "@/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { getCalculatorInquiryDatabasePool } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { runPaymentScheduleWithDealLock } from "@/lib/payment-schedule-deal-lock";
import { handlePaymentScheduleWebhook } from "@/lib/payment-schedule-webhook";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handlePaymentScheduleWebhook(request, {
    getConfig: getBitrix24Config,
    sync: (config, dealId, apply) =>
      runPaymentScheduleWithDealLock(
        getCalculatorInquiryDatabasePool, dealId, apply,
        (assertWriteAllowed) => new Bitrix24PaymentScheduleSyncService(new Bitrix24Client(config), config)
          .syncDeal(dealId, { apply, webhookSafety: true, assertWriteAllowed }),
      ),
    log: (entry) => console.info("[payment-schedule-webhook]", JSON.stringify(entry)),
  }, process.env);
}
