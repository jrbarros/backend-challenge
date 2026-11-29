-- The ledger: one immutable entry per balance change. "Não sobrescrever nem excluir lançamentos do ledger" (spec section 5.5) is enforced here,
-- not by the code that happens to be running: the trigger refuses UPDATE, DELETE and TRUNCATE from anyone, the owner included, and the
-- runtime role gets no privilege for them at all (migration 0005).

create table wallet_ledger_entries (
  id uuid primary key,
  wallet_id uuid not null,
  transaction_id uuid not null,
  direction text not null,
  amount numeric(20, 2) not null,
  currency text not null,
  balance_before numeric(20, 2) not null,
  balance_after numeric(20, 2) not null,
  -- the wallet's version after this movement: unique per wallet, so it orders the entries and pages the ledger
  wallet_version integer not null,
  created_at timestamptz not null default now(),
  constraint ck_ledger_direction check (direction in ('CREDIT', 'DEBIT')),
  constraint ck_ledger_amount check (amount > 0 and amount <> 'NaN'),
  constraint ck_ledger_balances check (balance_before >= 0 and balance_before <> 'NaN' and balance_after >= 0 and balance_after <> 'NaN'),
  -- a direction outside the enum is for ck_ledger_direction to refuse, so the arithmetic says nothing about it
  constraint ck_ledger_arithmetic check (
    case direction
      when 'CREDIT' then balance_after = balance_before + amount
      when 'DEBIT' then balance_after = balance_before - amount
      else true
    end
  ),
  constraint ck_ledger_version check (wallet_version >= 1),
  constraint uq_ledger_wallet_transaction unique (wallet_id, transaction_id),
  constraint uq_ledger_wallet_version unique (wallet_id, wallet_version),
  -- an entry exists only for an applied request, whose currency is the wallet's
  constraint fk_ledger_wallet_currency foreign key (wallet_id, currency) references wallets (id, currency),
  -- and it carries the wallet, currency and amount of its transaction
  constraint fk_ledger_transaction foreign key (transaction_id, wallet_id, currency, amount) references wager_transactions (id, wallet_id, currency, amount)
);

create function wallet_ledger_entries_append_only() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  raise exception 'the ledger is append-only: no update, no delete, no truncate'
    using errcode = '23001', constraint = 'wallet_ledger_entries_append_only';
  return null;
end
$$;

create trigger trg_ledger_no_update_delete before update or delete on wallet_ledger_entries
  for each row execute function wallet_ledger_entries_append_only();
create trigger trg_ledger_no_truncate before truncate on wallet_ledger_entries
  for each statement execute function wallet_ledger_entries_append_only();
