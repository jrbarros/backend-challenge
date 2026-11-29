-- The publisher finds the heads of the aggregates (the lowest pending seq of each) in seq order. Without this index that walk goes through the
-- whole history of published rows, which only grows; with it, it goes through the pending ones, which are few.
create index ix_outbox_pending_seq on outbox_messages (seq) where published_at is null and failed_at is null;
-- The purge of failed events goes by failed_at: failures are few, and without the index each purge would read the whole table to find them.
create index ix_outbox_failed on outbox_messages (failed_at) where failed_at is not null;
