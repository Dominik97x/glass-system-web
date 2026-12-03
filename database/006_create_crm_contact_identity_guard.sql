-- Durable contact identity reservations shared by both inquiry sources.
-- No customer contact details are stored in plaintext here.
create table if not exists crm_contact_identity_guard (
  identity_key text primary key check (identity_key ~ '^(email|phone):[0-9a-f]{64}$'),
  state text not null default 'idle' check (state in ('idle', 'reserved', 'review')),
  reservation_token uuid,
  crm_contact_id bigint check (crm_contact_id > 0),
  updated_at timestamptz not null default now(),
  constraint crm_contact_identity_guard_token_check check (
    (state = 'idle' and reservation_token is null)
    or (state in ('reserved', 'review') and reservation_token is not null)
  )
);

create index if not exists crm_contact_identity_guard_attention_idx
  on crm_contact_identity_guard (updated_at)
  where state in ('reserved', 'review');

create index if not exists crm_contact_identity_guard_token_idx
  on crm_contact_identity_guard (reservation_token)
  where state = 'reserved';
