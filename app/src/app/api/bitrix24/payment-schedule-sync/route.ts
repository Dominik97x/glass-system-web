import { Bitrix24Client } from "@/integrations/bitrix24/Bitrix24Client";
import { getBitrix24Config } from "@/integrations/bitrix24/Bitrix24Config";
import { Bitrix24PaymentScheduleSyncService } from "@/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { getCalculatorInquiryDatabasePool } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { runPaymentScheduleWithDealLock } from "@/lib/payment-schedule-deal-lock";
import { handlePaymentScheduleWebhook } from "@/lib/payment-schedule-webhook";

import { createPaymentScheduleManagement, paymentScheduleManagementEnabled } from "@/lib/payment-schedule-management";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handlePaymentScheduleWebhook(request, {
    getConfig: getBitrix24Config,
    sync: (config, dealId, apply) =>
      runPaymentScheduleWithDealLock(
        getCalculatorInquiryDatabasePool, dealId, apply,
        (assertWriteAllowed, lockedClient) => {
          const management = paymentScheduleManagementEnabled(process.env.BITRIX24_PAYMENT_SCHEDULE_MANAGEMENT_MODE)
            ? createPaymentScheduleManagement(
                new URL(config.webhookUrl).hostname,
                (sql, values) => lockedClient ? lockedClient.query(sql, values) : getCalculatorInquiryDatabasePool().query(sql, values),
                apply && lockedClient
                  ? (sql, values) => { assertWriteAllowed(); return lockedClient.query(sql, values); }
                  : undefined,
              )
            : undefined;
          return new Bitrix24PaymentScheduleSyncService(new Bitrix24Client(config), config)
            .syncDeal(dealId, { apply, webhookSafety: true, assertWriteAllowed, management });
        },
      ),
    log: (entry) => console.info("[payment-schedule-webhook]", JSON.stringify(entry)),
  }, process.env);
}
