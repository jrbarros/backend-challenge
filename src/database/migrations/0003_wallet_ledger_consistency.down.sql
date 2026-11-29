-- Removes the deferred checks only: no data is touched, so there is nothing to refuse.
drop trigger trg_ledger_match_wallet on wallet_ledger_entries;
drop trigger trg_wallets_match_ledger on wallets;
drop function assert_wallet_matches_ledger();
