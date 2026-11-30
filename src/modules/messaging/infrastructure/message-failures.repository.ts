import type { Database } from "../../../database/database";

// How many times a message failed for a reason nobody classified (consumer-errors.ts, UNKNOWN). Each call is a transaction of its own, so the
// count survives the failure that it counts, and a failure that rolled back the work of the message does not roll back its count.
export class MessageFailuresRepository {
  async increment(
    db: Database,
    consumerName: string,
    messageId: string,
  ): Promise<number> {
    const [row] = await db.transaction((tx) =>
      tx.query<{ failures: number }>(
        `insert into message_failures (consumer_name, message_id, failures) values (?, ?, 1)
         on conflict (consumer_name, message_id) do update set failures = message_failures.failures + 1, updated_at = now()
         returning failures`,
        [consumerName, messageId],
      ),
    );
    return row!.failures;
  }

  async clear(
    db: Database,
    consumerName: string,
    messageId: string,
  ): Promise<void> {
    await db.transaction((tx) =>
      tx.execute(
        "delete from message_failures where consumer_name = ? and message_id = ?",
        [consumerName, messageId],
      ),
    );
  }
}
