-- The publisher finds the heads of the aggregates (the lowest pending seq of each) in seq order. Without this index that walk goes through the
-- whole history of published rows, which only grows; with it, it goes through the pending ones, which are few.
-- Its last condition is always true (the table checks that attempts are never negative). It is there so that this index can be used only by a
-- statement that says the condition: the walk in seq order of the claim, and nothing else. There are two indexes over the pending events, this
-- one by seq and ix_outbox_pending by aggregate, and while the publishers keep up there is nothing pending when the statistics are taken: the
-- planner then holds both to be free, and it walked this one for the lookups by aggregate. A claim of a hundred events against a backlog of a
-- hundred thousand took a second and a half, where it takes four milliseconds through the other index (measured; the load test found it).
create index ix_outbox_pending_seq on outbox_messages (seq) where published_at is null and failed_at is null and attempts >= 0;
-- The purge of failed events goes by failed_at: failures are few, and without the index each purge would read the whole table to find them.
create index ix_outbox_failed on outbox_messages (failed_at) where failed_at is not null;
