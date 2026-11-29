-- The tables and columns of TEST-DESIGN section 3, as the invariant helpers and the db queries read them. Plan 2 replaces this with the real migrations.
-- No unique, foreign key or check constraints on purpose: the corruption tests must be able to write what a bug would write.
create table wallets (
  id uuid primary key,
  player_id uuid not null,
  currency text not null,
  balance numeric(20, 2) not null,
  version integer not null
);

create table wager_transactions (
  id uuid primary key,
  provider_id text not null,
  external_transaction_id text not null,
  idempotency_key text not null,
  wallet_id uuid not null,
  kind text not null,
  amount numeric(20, 2) not null,
  currency text not null,
  status text not null,
  failure_code text,
  reference_transaction_id uuid,
  result_balance_amount numeric(20, 2),
  result_balance_currency text
);

create table wallet_ledger_entries (
  id uuid primary key,
  wallet_id uuid not null,
  transaction_id uuid not null,
  direction text not null,
  amount numeric(20, 2) not null,
  currency text not null,
  balance_before numeric(20, 2) not null,
  balance_after numeric(20, 2) not null,
  wallet_version integer not null
);

create table inbox_messages (
  consumer_name text not null,
  message_id text not null,
  payload_hash text not null,
  processed_at timestamptz not null default now(),
  primary key (consumer_name, message_id)
);

create table outbox_messages (
  id uuid primary key,
  aggregate_id uuid not null,
  event_type text not null,
  payload jsonb not null,
  seq bigint generated always as identity,
  attempts integer not null default 0,
  published_at timestamptz,
  failed_at timestamptz
);

create table message_failures (
  consumer_name text not null,
  message_id text not null,
  failures integer not null,
  primary key (consumer_name, message_id)
);
