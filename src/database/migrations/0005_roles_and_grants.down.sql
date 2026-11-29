-- Takes the grants back. The role itself stays: it is cluster-wide and may serve other databases of the same server.
revoke all on wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages, message_failures from wagering_app;
revoke usage on schema public from wagering_app;
