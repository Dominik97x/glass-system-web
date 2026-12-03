import { resolveInquiryClaimPolicy } from "./InquirySyncWorker";
import type { InquiryQueuePolicy } from "./InquirySyncQueue";
import type { StoredCalculatorInquiryLead } from "@/domain/StoredCalculatorInquiryLead";
import {
  type CalculatorInquiryDatabaseRow,
  mapDatabaseRowToStoredCalculatorInquiryLead,
} from "@/inquiries/repositories/DatabaseCalculatorInquiryRepository";
import { runCalculatorInquiryDatabaseOperation } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";

const PROCESSING_STALE_AFTER_MINUTES = 10;

export class CalculatorInquiryBitrix24SyncStore {
  constructor(private readonly claimRun = runCalculatorInquiryDatabaseOperation) {}

  async claim(id: string, inputPolicy?: InquiryQueuePolicy): Promise<StoredCalculatorInquiryLead | null> {
    const policy = resolveInquiryClaimPolicy(inputPolicy);
    const result = await this.claimRun((pool) =>
      pool.query<CalculatorInquiryDatabaseRow>(
        `
          update calculator_inquiries
          set
            bitrix24_sync_status = 'processing',
            bitrix24_sync_attempts = bitrix24_sync_attempts + 1,
            bitrix24_last_attempt_at = now(),
            bitrix24_sync_started_at = now(),
            bitrix24_error = null,
            bitrix24_next_retry_at = null
          where id = $1
            and bitrix24_sync_status in ('pending', 'failed')
            and (
              bitrix24_next_retry_at is null
              or bitrix24_next_retry_at <= now()
            )
            and coalesce(bitrix24_error, '')
              not like 'MANUAL_REVIEW_REQUIRED:%'
          and ($2::timestamptz is null or (
              received_at >= $2::timestamptz
              and bitrix24_contact_id is null and bitrix24_deal_id is null
              and bitrix24_sync_attempts >= 0 and bitrix24_sync_attempts < $3::integer
              and left(coalesce(bitrix24_error, ''), length('MANUAL_REVIEW_REQUIRED:')) <> 'MANUAL_REVIEW_REQUIRED:'
              and (
                (bitrix24_sync_status = 'pending' and bitrix24_sync_attempts = 0 and coalesce(bitrix24_error, '') = '')
                or (bitrix24_sync_status = 'failed' and bitrix24_sync_attempts > 0
                    and bitrix24_next_retry_at is not null and bitrix24_next_retry_at <= now()
                    and coalesce(bitrix24_error, '') <> '')
              )
            ))
          returning *
        `,
        [id, policy?.notBefore ?? null, policy?.maxAttempts ?? null]
      )
    );

    const row = result.rows[0];
    return row ? mapDatabaseRowToStoredCalculatorInquiryLead(row) : null;
  }

  async markSuccess(
    id: string,
    contactId: number,
    dealId: number
  ): Promise<void> {
    await runCalculatorInquiryDatabaseOperation((pool) =>
      pool.query(
        `
          update calculator_inquiries
          set
            bitrix24_sync_status = 'synced',
            bitrix24_contact_id = $2,
            bitrix24_deal_id = $3,
            bitrix24_error = null,
            bitrix24_synced_at = now(),
            bitrix24_sync_started_at = null,
            bitrix24_next_retry_at = null
          where id = $1
        `,
        [id, contactId, dealId]
      )
    );
  }

  async markFailure(
    id: string,
    errorMessage: string,
    nextRetryAt: Date
  ): Promise<void> {
    await runCalculatorInquiryDatabaseOperation((pool) =>
      pool.query(
        `
          update calculator_inquiries
          set
            bitrix24_sync_status = 'failed',
            bitrix24_error = $2,
            bitrix24_sync_started_at = null,
            bitrix24_next_retry_at = $3
          where id = $1
            and bitrix24_sync_status = 'processing'
        `,
        [id, errorMessage.slice(0, 4000), nextRetryAt]
      )
    );
  }

  async resetForRetry(id: string): Promise<boolean> {
    const result = await runCalculatorInquiryDatabaseOperation((pool) =>
      pool.query(
        `
          update calculator_inquiries
          set
            bitrix24_sync_status = 'pending',
            bitrix24_error = null,
            bitrix24_sync_started_at = null,
            bitrix24_next_retry_at = null
          where id = $1
            and bitrix24_sync_status in ('pending', 'failed')
            and coalesce(bitrix24_error, '')
              not like 'MANUAL_REVIEW_REQUIRED:%'
        `,
        [id]
      )
    );

    return (result.rowCount ?? 0) > 0;
  }

  async findRetryableIds(
    limit: number,
    options: { allowHistoricalPreview?: boolean } = {}
  ): Promise<string[]> {
    const rawCutoff =
      process.env.BITRIX24_RETRY_NOT_BEFORE?.trim();

    if (!rawCutoff && !options.allowHistoricalPreview) {
      throw new Error("BITRIX24_RETRY_NOT_BEFORE_REQUIRED");
    }

    let cutoff: string | null = null;

    if (rawCutoff) {
      const parsed = new Date(rawCutoff);

      if (!Number.isFinite(parsed.getTime())) {
        throw new Error("INVALID_BITRIX24_RETRY_NOT_BEFORE");
      }

      cutoff = parsed.toISOString();
    }

    const result = await runCalculatorInquiryDatabaseOperation(
      (pool) =>
        pool.query<{ id: string }>(
          `
            select id
            from calculator_inquiries
            where bitrix24_sync_status in ('pending', 'failed')
              and (
                bitrix24_next_retry_at is null
                or bitrix24_next_retry_at <= now()
              )
              and coalesce(bitrix24_error, '')
                not like 'MANUAL_REVIEW_REQUIRED:%'
              and (
                $2::timestamptz is null
                or received_at >= $2::timestamptz
              )
            order by received_at asc
            limit $1
          `,
          [limit, cutoff]
        )
    );

    return result.rows.map((row) => row.id);
  }

  async findStaleProcessingIds(
    limit: number
  ): Promise<string[]> {
    const result = await runCalculatorInquiryDatabaseOperation(
      (pool) =>
        pool.query<{ id: string }>(
          `
            select id
            from calculator_inquiries
            where bitrix24_sync_status = 'processing'
              and (
                bitrix24_sync_started_at is null
                or bitrix24_sync_started_at <
                  now() - make_interval(mins => $2::int)
              )
            order by received_at asc
            limit $1
          `,
          [limit, PROCESSING_STALE_AFTER_MINUTES]
        )
    );

    return result.rows.map((row) => row.id);
  }
}
