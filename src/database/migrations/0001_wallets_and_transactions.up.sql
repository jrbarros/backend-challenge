-- Wallets and wager transactions. Every rule of the spec (section 5.9) that can live in the schema lives here: uniqueness of the
-- idempotency keys, one reversal per reference, non-negative money without NaN, terminal states that never change.

create table wallets (
  id uuid primary key,
  player_id uuid not null,
  currency text not null,
  balance numeric(20, 2) not null,
  -- starts at 1 and moves only when the balance does; an integer: the tests and the driver read it as a number
  version integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- numeric accepts NaN, and NaN compares greater than every number, so `balance >= 0` alone lets it through
  constraint ck_wallet_balance check (balance >= 0 and balance <> 'NaN'),
  constraint ck_wallet_version check (version >= 1),
  constraint ck_wallet_currency check (currency ~ '^[A-Z]{3}$'),
  constraint uq_wallet_player_currency unique (player_id, currency),
  constraint uq_wallet_id_currency unique (id, currency)
);

create table wager_transactions (
  id uuid primary key,
  provider_id text not null,
  external_transaction_id text not null,
  idempotency_key text not null,
  payload_hash text not null,
  wallet_id uuid not null,
  player_id uuid not null,
  round_id text not null,
  game_id text not null,
  kind text not null,
  amount numeric(20, 2) not null,
  -- the currency of the request, not of the wallet: a request in another currency is stored as REJECTED/CURRENCY_MISMATCH and replayed
  currency text not null,
  status text not null,
  failure_code text,
  reference_external_transaction_id text,
  reference_transaction_id uuid,
  -- the balance the request saw when it ended, in the currency of the wallet: what a replay answers
  result_balance_amount numeric(20, 2),
  result_balance_currency text,
  expires_at timestamptz,
  next_attempt_at timestamptz,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  constraint fk_tx_wallet foreign key (wallet_id) references wallets (id),
  constraint fk_tx_reference foreign key (reference_transaction_id) references wager_transactions (id),
  constraint ck_tx_provider_id check (char_length(provider_id) between 1 and 64),
  constraint ck_tx_external_id check (char_length(external_transaction_id) between 1 and 128),
  constraint ck_tx_idempotency_key check (char_length(idempotency_key) between 1 and 255),
  constraint ck_tx_payload_hash check (payload_hash ~ '^v1:[0-9a-f]{64}$'),
  constraint ck_tx_round_id check (char_length(round_id) between 1 and 64),
  constraint ck_tx_game_id check (char_length(game_id) between 1 and 64),
  constraint ck_tx_kind check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
  constraint ck_tx_status check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
  -- zero only for a LOSS, which carries the bet as information and moves nothing
  constraint ck_tx_amount check (amount <> 'NaN' and (amount > 0 or kind = 'LOSS')),
  constraint ck_tx_currency check (currency ~ '^[A-Z]{3}$'),
  constraint ck_tx_attempts check (attempts >= 0),
  constraint ck_tx_terminal_processed_at check (status not in ('PROCESSED', 'REJECTED', 'FAILED') or processed_at is not null),
  constraint ck_tx_failure_code check ((failure_code is not null) = (status in ('REJECTED', 'FAILED'))),
  constraint ck_tx_reference_required check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null),
  -- without this a PROCESSED reversal with a NULL reference would slip past the partial unique index below
  constraint ck_tx_reference_resolved check (not (status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK')) or reference_transaction_id is not null),
  constraint ck_tx_result_balance check (
    (status not in ('PROCESSED', 'REJECTED') or (result_balance_amount is not null and result_balance_currency is not null))
    and (result_balance_amount is null or (result_balance_amount >= 0 and result_balance_amount <> 'NaN'))
  ),
  constraint ck_tx_pending_schedule check (status <> 'PENDING_REFERENCE' or (expires_at is not null and next_attempt_at is not null)),
  -- idempotency is per provider: a global key would collide between providers
  constraint uq_tx_provider_key unique (provider_id, idempotency_key),
  constraint uq_tx_provider_external unique (provider_id, external_transaction_id),
  -- the target of the composite foreign key of the ledger: an entry carries the wallet, currency and amount of its transaction
  constraint uq_tx_ledger_target unique (id, wallet_id, currency, amount)
);

-- One PROCESSED reversal per reference, of any kind: REFUND then ROLLBACK of the same BET would credit twice. A rejected reversal
-- does not take the place, and WIN or LOSS referencing a BET are not reversals.
create unique index uq_tx_single_reversal on wager_transactions (reference_transaction_id) where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK');
create index ix_tx_pending_due on wager_transactions (next_attempt_at) where status = 'PENDING_REFERENCE';
create index ix_tx_pending_by_reference on wager_transactions (provider_id, wallet_id, reference_external_transaction_id) where status = 'PENDING_REFERENCE';

create function wager_transactions_guard() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
    raise exception 'wager transaction % is % and cannot change', old.id, old.status
      using errcode = '23001', constraint = 'wager_transactions_terminal_state';
  end if;
  if new.id is distinct from old.id
    or new.provider_id is distinct from old.provider_id
    or new.external_transaction_id is distinct from old.external_transaction_id
    or new.idempotency_key is distinct from old.idempotency_key
    or new.payload_hash is distinct from old.payload_hash
    or new.wallet_id is distinct from old.wallet_id
    or new.player_id is distinct from old.player_id
    or new.round_id is distinct from old.round_id
    or new.game_id is distinct from old.game_id
    or new.kind is distinct from old.kind
    or new.amount is distinct from old.amount
    or new.currency is distinct from old.currency
    or new.reference_external_transaction_id is distinct from old.reference_external_transaction_id
    or new.created_at is distinct from old.created_at
    or (old.reference_transaction_id is not null and new.reference_transaction_id is distinct from old.reference_transaction_id)
  then
    raise exception 'what identifies wager transaction % cannot change', old.id
      using errcode = '23001', constraint = 'wager_transactions_identity_immutable';
  end if;
  if new.status = 'PENDING' and old.status <> 'PENDING' then
    raise exception 'wager transaction % cannot go back to PENDING', old.id
      using errcode = '23001', constraint = 'wager_transactions_invalid_transition';
  end if;
  return new;
end
$$;

create trigger trg_wager_transactions_guard before update on wager_transactions
  for each row execute function wager_transactions_guard();

create function wager_transactions_append_only() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  raise exception 'wager transactions are kept for ever: no delete, no truncate'
    using errcode = '23001', constraint = 'wager_transactions_append_only';
  return null;
end
$$;

create trigger trg_wager_transactions_no_delete before delete on wager_transactions
  for each row execute function wager_transactions_append_only();
create trigger trg_wager_transactions_no_truncate before truncate on wager_transactions
  for each statement execute function wager_transactions_append_only();
