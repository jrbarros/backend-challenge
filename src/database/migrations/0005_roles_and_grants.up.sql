-- The runtime role. The migrator (the owner) creates and changes the schema; the service connects as `wagering_app`, which owns nothing, can
-- do no DDL and no TRUNCATE, and on the ledger has only SELECT and INSERT: the immutability of the ledger holds against the application too.
--
-- The password below is the development default. A deployment must `ALTER ROLE wagering_app PASSWORD '...'` (the role is cluster-wide, so
-- several databases migrating at once can race to create it: both outcomes of the race are swallowed).
do $$
begin
  create role wagering_app login password 'wagering_app' nosuperuser nocreatedb nocreaterole noinherit;
exception
  when duplicate_object or unique_violation then null;
end
$$;

grant usage on schema public to wagering_app;

grant select, insert, update on wallets, wager_transactions to wagering_app;
grant select, insert on wallet_ledger_entries to wagering_app;
-- the inbox is only ever written once and purged by age
grant select, insert, delete on inbox_messages to wagering_app;
-- the outbox: the publisher leases and marks rows (update), the retention deletes published ones (a trigger refuses the others)
grant select, insert, update, delete on outbox_messages, message_failures to wagering_app;
-- nothing on schema_migrations: only the owner runs migrations
