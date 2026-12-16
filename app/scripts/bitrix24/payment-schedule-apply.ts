import { Bitrix24Client } from "../../src/integrations/bitrix24/Bitrix24Client";
import { getBitrix24Config } from "../../src/integrations/bitrix24/Bitrix24Config";
import { Bitrix24PaymentScheduleSyncService } from "../../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { getCalculatorInquiryDatabasePool } from "../../src/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { runPaymentScheduleWithDealLock } from "../../src/lib/payment-schedule-deal-lock";

// Standalone CLI only: environment must already be loaded by the caller.
export async function applyPaymentScheduleSafely(dealId: number) {
  const config = getBitrix24Config();
  if (!config.enabled) throw new Error("BITRIX24_DISABLED");
  const service = new Bitrix24PaymentScheduleSyncService(new Bitrix24Client(config), config);
  const pool = getCalculatorInquiryDatabasePool();
  try {
    return await runPaymentScheduleWithDealLock(() => pool, dealId, true,
      () => service.syncDeal(dealId, { apply: true }));
  } finally {
    await pool.end();
  }
}
