-- Refuses to run when it would lose financial data: wallets and transactions are the record of the money.
do $$
begin
  if exists (select 1 from wallets) or exists (select 1 from wager_transactions) then
    raise exception 'refusing to drop financial data: wallets or wager_transactions still hold rows' using errcode = '55000';
  end if;
end
$$;

drop table wager_transactions; -- its triggers and indexes go with it
drop function wager_transactions_guard();
drop function wager_transactions_append_only();
drop table wallets;
