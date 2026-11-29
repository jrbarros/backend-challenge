-- Refuses to run when it would lose financial data: the ledger is the audit trail of the money and cannot be rebuilt from anything else.
do $$
begin
  if exists (select 1 from wallet_ledger_entries) then
    raise exception 'refusing to drop financial data: wallet_ledger_entries still holds rows' using errcode = '55000';
  end if;
end
$$;

drop table wallet_ledger_entries; -- its triggers go with it
drop function wallet_ledger_entries_append_only();
