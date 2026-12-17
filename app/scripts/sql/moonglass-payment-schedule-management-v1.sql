-- Apply explicitly to the application's database before enabling registry mode.
-- No data is imported and no existing tables or Bitrix fields are modified.
BEGIN;
CREATE TABLE IF NOT EXISTS public.moonglass_payment_schedule_management (
  portal_host text NOT NULL CHECK (portal_host <> ''),
  deal_id integer NOT NULL CHECK (deal_id > 0),
  schedule_fingerprint text NOT NULL CHECK (schedule_fingerprint ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (portal_host, deal_id)
);
COMMIT;
