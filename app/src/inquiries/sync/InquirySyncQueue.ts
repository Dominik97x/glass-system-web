import { runCalculatorInquiryDatabaseOperation } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";

export type InquiryQueueSource = "calculator" | "contact";
export interface InquiryQueuePolicy {
  notBefore: string;
  maxAttempts: number;
  limit: number;
}

const TABLES = {
  calculator: "calculator_inquiries",
  contact: "contact_inquiries",
} as const;

export function validateInquiryQueuePolicy(policy: InquiryQueuePolicy): InquiryQueuePolicy {
  // Require an explicit, unambiguous UTC cutoff. No fallback to all history.
  const cutoff = policy.notBefore;
  if (typeof cutoff !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(cutoff)) {
    throw new Error("QUEUE_CUTOFF_REQUIRED_UTC");
  }
  const date = new Date(cutoff);
  const canonical = cutoff.includes(".") ? cutoff : cutoff.replace(/Z$/, ".000Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical) {
    throw new Error("QUEUE_CUTOFF_INVALID");
  }
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1 || policy.maxAttempts > 10) {
    throw new Error("QUEUE_MAX_ATTEMPTS_INVALID");
  }
  if (!Number.isInteger(policy.limit) || policy.limit < 1 || policy.limit > 50) {
    throw new Error("QUEUE_LIMIT_INVALID");
  }
  return { notBefore: canonical, maxAttempts: policy.maxAttempts, limit: policy.limit };
}

export interface InquiryQueueSnapshot {
  counts: Record<string, number>;
  readyIds: string[];
}
export interface ContactEmailSnapshot {
  channel: "internal" | "customer";
  status: string;
  total: number;
  inquiriesOlderThan15Min: number;
}

// Read-only planner. This module deliberately has no CRM client and no claim/reset methods.
export class InquirySyncQueue {
  constructor(private readonly run = runCalculatorInquiryDatabaseOperation) {}

  async inspect(source: InquiryQueueSource, input: InquiryQueuePolicy): Promise<InquiryQueueSnapshot> {
    const policy = validateInquiryQueuePolicy(input);
    if (source !== "calculator" && source !== "contact") throw new Error("QUEUE_SOURCE_INVALID");
    const table = TABLES[source];
    const result = await this.run(pool => pool.query<InquiryQueueSnapshot>(`
      with classified as (
        select id, received_at,
          case
            when bitrix24_sync_status = 'synced' then 'synced'
            when bitrix24_sync_status = 'not_configured' then 'not_configured'
            when bitrix24_sync_status = 'processing' then
              case when bitrix24_sync_started_at is null
                      or bitrix24_sync_started_at < now() - interval '10 minutes'
                   then 'processing_needs_review' else 'processing' end
            when bitrix24_sync_status is null
              or bitrix24_sync_status not in ('pending', 'failed') then 'manual_review'
            when received_at is null or received_at < $1::timestamptz then 'historical_excluded'
            when left(coalesce(bitrix24_error, ''), length('MANUAL_REVIEW_REQUIRED:')) = 'MANUAL_REVIEW_REQUIRED:'
              or bitrix24_contact_id is not null or bitrix24_deal_id is not null then 'manual_review'
            when bitrix24_sync_attempts is null or bitrix24_sync_attempts < 0 then 'manual_review'
            when bitrix24_sync_attempts >= $2::integer then 'attempt_limit_reached'
            when bitrix24_sync_status = 'pending' and
                 (bitrix24_sync_attempts <> 0 or coalesce(bitrix24_error, '') <> '') then 'manual_review'
            when bitrix24_sync_status = 'failed' and
                 (bitrix24_sync_attempts = 0 or bitrix24_next_retry_at is null
                  or coalesce(bitrix24_error, '') = ''
                  or ($4::boolean and bitrix24_error is distinct from 'CRM_READ_FAILED')) then 'manual_review'
            when bitrix24_next_retry_at > now() then 'scheduled'
            else 'ready'
          end as bucket
        from ${table}
      ), totals as (
        select bucket, count(*) as amount from classified group by bucket
      ), candidates as (
        select id, received_at from classified where bucket = 'ready'
        order by received_at, id limit $3::integer
      )
      select coalesce((select jsonb_object_agg(bucket, amount) from totals), '{}'::jsonb) as counts,
             coalesce((select jsonb_agg(id order by received_at, id) from candidates), '[]'::jsonb) as "readyIds"
    `, [policy.notBefore, policy.maxAttempts, policy.limit, source === "contact"]));
    const snapshot = result.rows[0];
    if (!snapshot || !snapshot.counts || !Array.isArray(snapshot.readyIds)) throw new Error("QUEUE_REPORT_UNVERIFIED");
    return snapshot;
  }

  async inspectContactEmails(): Promise<ContactEmailSnapshot[]> {
    const result = await this.run(pool => pool.query<ContactEmailSnapshot>(`
      select channel, status, count(*)::integer as total,
             count(*) filter (where received_at < now() - interval '15 minutes')::integer as "inquiriesOlderThan15Min"
      from (
        select 'internal' as channel, internal_email_status as status, received_at from contact_inquiries
        union all
        select 'customer' as channel, customer_email_status as status, received_at from contact_inquiries
      ) channels
      group by channel, status order by channel, status
    `));
    return result.rows;
  }
}
