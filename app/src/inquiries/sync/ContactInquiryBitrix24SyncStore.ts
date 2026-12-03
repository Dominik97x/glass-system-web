import { resolveInquiryClaimPolicy } from "./InquirySyncWorker";
import type { InquiryQueuePolicy } from "./InquirySyncQueue";
import type { ContactInquiry } from "@/inquiries/repositories/ContactInquiryRepository";
import { runCalculatorInquiryDatabaseOperation } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";

interface ClaimedRow {
  id: string;
  received_at: string | Date;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  topic: ContactInquiry["topic"];
  customer_message: string;
  attribution: ContactInquiry["attribution"] | null;
  bitrix24_sync_attempts: number;
}

export class ContactInquiryBitrix24SyncStore {
  constructor(private readonly run = runCalculatorInquiryDatabaseOperation) {}

  async claim(id: string, inputPolicy?: InquiryQueuePolicy): Promise<{ inquiry: ContactInquiry; attempt: number } | null> {
    const policy = resolveInquiryClaimPolicy(inputPolicy);
    const result = await this.run(pool => pool.query<ClaimedRow>(`
      update contact_inquiries
      set bitrix24_sync_status = 'processing',
          bitrix24_sync_attempts = bitrix24_sync_attempts + 1,
          bitrix24_sync_started_at = now(),
          bitrix24_last_attempt_at = now(),
          bitrix24_next_retry_at = null,
          bitrix24_error = null
      where id = $1
        and bitrix24_sync_status in ('pending', 'failed')
        and (bitrix24_next_retry_at is null or bitrix24_next_retry_at <= now())
        and coalesce(bitrix24_error, '') not like 'MANUAL_REVIEW_REQUIRED:%'
      and ($2::timestamptz is null or (
              received_at >= $2::timestamptz
              and bitrix24_contact_id is null and bitrix24_deal_id is null
              and bitrix24_sync_attempts >= 0 and bitrix24_sync_attempts < $3::integer
              and left(coalesce(bitrix24_error, ''), length('MANUAL_REVIEW_REQUIRED:')) <> 'MANUAL_REVIEW_REQUIRED:'
              and (
                (bitrix24_sync_status = 'pending' and bitrix24_sync_attempts = 0 and coalesce(bitrix24_error, '') = '')
                or (bitrix24_sync_status = 'failed' and bitrix24_sync_attempts > 0
                    and bitrix24_next_retry_at is not null and bitrix24_next_retry_at <= now()
                    and coalesce(bitrix24_error, '') <> '' and bitrix24_error = 'CRM_READ_FAILED')
              )
            ))
      returning id, received_at, customer_name, customer_email, customer_phone,
                topic, customer_message, attribution, bitrix24_sync_attempts
    `, [id, policy?.notBefore ?? null, policy?.maxAttempts ?? null]));
    const row = result.rows[0];
    if (!row) return null;
    return {
      attempt: row.bitrix24_sync_attempts,
      inquiry: {
        id: row.id,
        receivedAt: new Date(typeof row.received_at === "string" ? row.received_at : row.received_at.getTime()).toISOString(),
        customer: { name: row.customer_name, email: row.customer_email, phone: row.customer_phone },
        topic: row.topic,
        message: row.customer_message,
        attribution: row.attribution ?? undefined,
      },
    };
  }

  async markSuccess(id: string, attempt: number, contactId: number, dealId: number): Promise<void> {
    await this.run(async pool => {
      const changed = await pool.query(`
        update contact_inquiries
        set bitrix24_sync_status = 'synced', bitrix24_contact_id = $3,
            bitrix24_deal_id = $4, bitrix24_synced_at = now(),
            bitrix24_sync_started_at = null, bitrix24_next_retry_at = null,
            bitrix24_error = null
        where id = $1 and bitrix24_sync_attempts = $2
          and bitrix24_sync_status = 'processing'
        returning id
      `, [id, attempt, contactId, dealId]);
      if (changed.rows.length === 1) return;
      // A repeated database operation may follow a committed update.
      const existing = await pool.query(`
        select id from contact_inquiries
        where id = $1 and bitrix24_sync_attempts = $2
          and bitrix24_sync_status = 'synced'
          and bitrix24_contact_id = $3 and bitrix24_deal_id = $4
      `, [id, attempt, contactId, dealId]);
      if (existing.rows.length !== 1) throw new Error("SYNC_SUCCESS_NOT_CONFIRMED");
    });
  }

  async markFailure(id: string, attempt: number, code: string, nextRetryAt: string | null): Promise<void> {
    await this.run(async pool => {
      await pool.query(`
        update contact_inquiries
        set bitrix24_sync_status = 'failed', bitrix24_error = $3,
            bitrix24_next_retry_at = $4::timestamptz, bitrix24_sync_started_at = null
        where id = $1 and bitrix24_sync_attempts = $2
          and bitrix24_sync_status = 'processing'
      `, [id, attempt, code, nextRetryAt]);
    });
  }
}
