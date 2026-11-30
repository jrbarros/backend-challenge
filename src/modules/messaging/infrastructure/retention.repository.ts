// What ages out: published events (and failed ones), inbox rows, failure counts. Each purge deletes in batches with SKIP LOCKED, in statements of
// their own, until a batch comes back short, so a purge never holds many rows or waits for one that someone else has. An event that was not
// published is never selected: it is a confirmed event nobody has been told about, and a trigger of the schema refuses to delete it anyway.
import type { Database } from "../../../database/database";

export interface Purge {
  olderThanMs: number;
  batch: number;
}

export class RetentionRepository {
  constructor(private readonly db: Database) {}

  // Published and failed events older than the limit, in one statement shape: each of the two conditions has its own partial index, which the
  // planner combines. Ordered by id so that two purges on two instances take rows in the same order.
  purgeOutbox(o: Purge): Promise<number> {
    return this.drain(
      o,
      `delete from outbox_messages where id in (
         select id from outbox_messages
          where published_at < now() - (? * interval '1 millisecond') or failed_at < now() - (? * interval '1 millisecond')
          order by id limit ? for update skip locked
       ) returning id`,
      (ms, batch) => [ms, ms, batch],
    );
  }

  // The runtime role cannot UPDATE the inbox (a row is written once), and locking rows takes that privilege: this one has no lock clause. Two
  // purges that meet on a row are decided by the delete itself: the second finds it gone.
  purgeInbox(o: Purge): Promise<number> {
    return this.drain(
      o,
      `delete from inbox_messages where (consumer_name, message_id) in (
         select consumer_name, message_id from inbox_messages where processed_at < now() - (? * interval '1 millisecond') order by processed_at limit ?
       ) returning message_id`,
    );
  }

  purgeFailures(o: Purge): Promise<number> {
    return this.drain(
      o,
      `delete from message_failures where (consumer_name, message_id) in (
         select consumer_name, message_id from message_failures where updated_at < now() - (? * interval '1 millisecond') order by updated_at limit ? for update skip locked
       ) returning message_id`,
    );
  }

  private async drain(
    o: Purge,
    sql: string,
    bind: (ms: number, batch: number) => number[] = (ms, batch) => [ms, batch],
  ): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = (await this.db.query(sql, bind(o.olderThanMs, o.batch)))
        .length;
      total += deleted;
      if (deleted < o.batch) return total; // a short batch is the last one
    }
  }
}
