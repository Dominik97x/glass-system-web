-- Durable delivery state for operational alerts. No customer data.
create table if not exists inquiry_alert_delivery_state (
  singleton integer primary key check (singleton = 1),
  acknowledged jsonb not null default '{}'::jsonb check (jsonb_typeof(acknowledged) = 'object'),
  state text not null default 'idle' check (state in ('idle','sending','review')),
  delivery_token uuid,
  pending_alerts jsonb,
  started_at timestamptz,
  provider_id text,
  updated_at timestamptz not null default now(),
  check ((state = 'idle' and delivery_token is null and pending_alerts is null and started_at is null)
    or (state in ('sending','review') and delivery_token is not null and pending_alerts is not null
      and jsonb_typeof(pending_alerts) = 'array' and started_at is not null))
);
insert into inquiry_alert_delivery_state(singleton) values(1) on conflict(singleton) do nothing;
