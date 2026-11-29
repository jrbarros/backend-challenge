-- At COMMIT, the balance and the version of a wallet are the balance_after and the wallet_version of its last ledger entry; a wallet with no
-- entries is at 0.00 and version 1. Two deferred constraint triggers, one on each table, so a balance that moved without an entry (or an
-- entry without the balance) cannot be committed, in whatever order the statements ran. The check is two index lookups: it never sums the
-- history (a SUM is O(history) and would lock the wallet), because every entry carries the balance it leaves behind.

create function assert_wallet_matches_ledger() returns trigger language plpgsql set search_path = pg_catalog, public as $$
declare
  target uuid;
  w record;
  last_entry record;
begin
  if tg_table_name = 'wallets' then
    target := new.id;
  else
    target := new.wallet_id;
  end if;

  select balance, version into w from wallets where id = target;
  if not found then
    return null; -- a ledger row cannot outlive its wallet (foreign key); nothing to compare
  end if;

  select balance_after, wallet_version into last_entry
    from wallet_ledger_entries where wallet_id = target order by wallet_version desc limit 1;
  if not found then
    if w.balance <> 0 or w.version <> 1 then
      raise exception 'wallet % has a balance or a version above its start and no ledger entry behind it', target
        using errcode = '23514', constraint = 'wallet_matches_last_ledger_entry';
    end if;
  elsif w.balance <> last_entry.balance_after or w.version <> last_entry.wallet_version then
    raise exception 'wallet % does not match its last ledger entry', target
      using errcode = '23514', constraint = 'wallet_matches_last_ledger_entry';
  end if;
  return null;
end
$$;

create constraint trigger trg_wallets_match_ledger after insert or update on wallets
  deferrable initially deferred for each row execute function assert_wallet_matches_ledger();
create constraint trigger trg_ledger_match_wallet after insert on wallet_ledger_entries
  deferrable initially deferred for each row execute function assert_wallet_matches_ledger();
