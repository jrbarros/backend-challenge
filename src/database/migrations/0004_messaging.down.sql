-- An unpublished event is a confirmed event nobody has been told about yet: losing it is what the spec forbids, so this refuses while any is
-- left. Published history and the inbox can be dropped (the transactions themselves still guard idempotency).
do $$
begin
  if exists (select 1 from outbox_messages where published_at is null and failed_at is null) then
    raise exception 'refusing to drop financial data: outbox_messages still holds events that were not published' using errcode = '55000';
  end if;
end
$$;

drop table message_failures;
drop table outbox_messages; -- its triggers go with it
drop function outbox_guard();
drop table inbox_messages;
