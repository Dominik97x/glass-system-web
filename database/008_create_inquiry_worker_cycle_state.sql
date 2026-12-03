-- One durable reservation for the scheduled CRM worker, not a lease.
create table if not exists inquiry_worker_cycle_state (
  singleton smallint primary key check (singleton = 1),
  state text not null default 'idle' check (state in ('idle','running')),
  cycle_token uuid,
  started_at timestamptz,
  finished_at timestamptz,
  last_success_at timestamptz,
  last_outcome text not null default 'never' check (last_outcome in ('never','success','failed')),
  check ((state = 'running' and cycle_token is not null and started_at is not null)
    or (state = 'idle' and cycle_token is null)),
  check ((last_outcome = 'never' and finished_at is null) or
    (last_outcome <> 'never' and finished_at is not null)),
  check (last_outcome <> 'success' or last_success_at is not null)
);
insert into inquiry_worker_cycle_state(singleton) values (1) on conflict (singleton) do nothing;
