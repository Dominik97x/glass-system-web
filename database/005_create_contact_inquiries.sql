create table if not exists contact_inquiries (
  id text primary key,

  source text not null default 'contact_form',
  received_at timestamptz not null,

  customer_name text not null,
  customer_email text not null,
  customer_phone text not null,

  topic text not null,
  customer_message text not null,

  attribution jsonb,

  bitrix24_sync_status text not null default 'pending',
  bitrix24_contact_id bigint,
  bitrix24_deal_id bigint,
  bitrix24_sync_attempts integer not null default 0,
  bitrix24_error text,
  bitrix24_last_attempt_at timestamptz,
  bitrix24_sync_started_at timestamptz,
  bitrix24_synced_at timestamptz,
  bitrix24_next_retry_at timestamptz,

  internal_email_status text not null default 'pending',
  internal_email_provider_id text,
  internal_email_error text,

  customer_email_status text not null default 'pending',
  customer_email_provider_id text,
  customer_email_error text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint contact_inquiries_source_check
    check (source = 'contact_form'),

  constraint contact_inquiries_topic_check
    check (
      topic in (
        'general',
        'winter_garden',
        'terrace_roof',
        'calculator',
        'other'
      )
    ),

  constraint contact_inquiries_sync_status_check
    check (
      bitrix24_sync_status in (
        'not_configured',
        'pending',
        'processing',
        'synced',
        'failed'
      )
    ),

  constraint contact_inquiries_attempts_check
    check (bitrix24_sync_attempts >= 0),

  constraint contact_inquiries_synced_ids_check
    check (
      bitrix24_sync_status <> 'synced'
      or (
        bitrix24_contact_id is not null
        and bitrix24_contact_id > 0
        and bitrix24_deal_id is not null
        and bitrix24_deal_id > 0
        and bitrix24_synced_at is not null
      )
    ),

  constraint contact_inquiries_internal_email_check
    check (
      internal_email_status in (
        'pending',
        'sending',
        'accepted',
        'failed',
        'manual_review'
      )
    ),

  constraint contact_inquiries_customer_email_check
    check (
      customer_email_status in (
        'pending',
        'sending',
        'accepted',
        'failed',
        'manual_review'
      )
    )
);

create index if not exists contact_inquiries_received_at_idx
  on contact_inquiries (received_at desc);

create index if not exists contact_inquiries_email_idx
  on contact_inquiries (customer_email);

create index if not exists contact_inquiries_phone_idx
  on contact_inquiries (customer_phone);

create index if not exists contact_inquiries_retry_idx
  on contact_inquiries (
    bitrix24_sync_status,
    bitrix24_next_retry_at,
    received_at
  )
  where bitrix24_sync_status in ('pending', 'failed');

create index if not exists contact_inquiries_processing_idx
  on contact_inquiries (bitrix24_sync_started_at)
  where bitrix24_sync_status = 'processing';

create unique index if not exists contact_inquiries_deal_id_idx
  on contact_inquiries (bitrix24_deal_id)
  where bitrix24_deal_id is not null;

create or replace function set_contact_inquiries_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists contact_inquiries_set_updated_at
  on contact_inquiries;

create trigger contact_inquiries_set_updated_at
before update on contact_inquiries
for each row
execute function set_contact_inquiries_updated_at();
