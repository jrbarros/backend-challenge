-- Messaging: the inbox that makes a redelivered command harmless, the outbox that holds every event written in a financial transaction until
-- it is published, and the counter of the consumer's own failures per message (DESIGN 6.7 and 6.8).

create table inbox_messages (
  consumer_name text not null,
  message_id text not null,
  -- the hash of the envelope (idempotency key plus business hash): another key under the same message id is a conflict
  payload_hash text not null,
  -- written in the financial transaction, so receipt and processing are one instant
  processed_at timestamptz not null default now(),
  primary key (consumer_name, message_id),
  constraint ck_inbox_consumer_name check (char_length(consumer_name) between 1 and 64),
  constraint ck_inbox_message_id check (char_length(message_id) between 1 and 128),
  constraint ck_inbox_payload_hash check (payload_hash ~ '^v1:[0-9a-f]{64}$')
);
create index ix_inbox_processed_at on inbox_messages (processed_at);

create table outbox_messages (
  id uuid primary key, -- the eventId: also the deduplication id of the events queue
  aggregate_id uuid not null, -- the wallet, which is the FIFO message group
  event_type text not null,
  payload jsonb not null, -- the envelope of the event as it goes to the queue
  -- assigned by the database at insert, under the wallet lock: the order of publication, never occurred_at
  seq bigint generated always as identity,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  locked_until timestamptz,
  published_at timestamptz,
  failed_at timestamptz,
  failure_code text,
  created_at timestamptz not null default now(),
  constraint uq_outbox_seq unique (seq),
  constraint ck_outbox_event_type check (char_length(event_type) between 1 and 64),
  constraint ck_outbox_attempts check (attempts >= 0),
  constraint ck_outbox_one_outcome check (published_at is null or failed_at is null)
);
create index ix_outbox_pending on outbox_messages (aggregate_id, seq) where published_at is null and failed_at is null;
create index ix_outbox_published on outbox_messages (published_at) where published_at is not null;

create function outbox_guard() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if tg_op = 'TRUNCATE' then
    raise exception 'the outbox holds events that have not been published: no truncate'
      using errcode = '23001', constraint = 'outbox_messages_unpublished_not_deletable';
  end if;
  if tg_op = 'DELETE' then
    if old.published_at is null and old.failed_at is null then
      raise exception 'outbox event % is not published yet and cannot be deleted', old.id
        using errcode = '23001', constraint = 'outbox_messages_unpublished_not_deletable';
    end if;
    return old;
  end if;
  if new.id is distinct from old.id or new.aggregate_id is distinct from old.aggregate_id or new.event_type is distinct from old.event_type
    or new.payload is distinct from old.payload or new.seq is distinct from old.seq then
    raise exception 'outbox event % cannot change, only its delivery state', old.id
      using errcode = '23001', constraint = 'outbox_messages_event_immutable';
  end if;
  return new;
end
$$;

create trigger trg_outbox_guard before update or delete on outbox_messages
  for each row execute function outbox_guard();
create trigger trg_outbox_no_truncate before truncate on outbox_messages
  for each statement execute function outbox_guard();

create table message_failures (
  consumer_name text not null,
  message_id text not null,
  failures integer not null,
  updated_at timestamptz not null default now(),
  primary key (consumer_name, message_id),
  constraint ck_failures_count check (failures >= 0)
);
