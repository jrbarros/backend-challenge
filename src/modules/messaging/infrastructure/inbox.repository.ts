import type { Tx } from "../../../database/database";
import { invariantViolation } from "../../../database/db-error";

export type InboxOutcome =
  { inserted: true } | { inserted: false; storedHash: string };

// The inbox is written in the financial transaction, so that receiving and processing are one instant: a message that is in the inbox has
// its effect, and a message that has its effect is in the inbox. The primary key is (consumer, message id).
export class InboxRepository {
  // A new message is inserted. One that is there already says what it was when it came: the caller compares the hash with its own. The insert
  // waits for a row that another transaction is still writing under the same key, so a message that two processes deliver at once is a new
  // one for exactly one of them.
  async insertOrGet(
    tx: Tx,
    consumerName: string,
    messageId: string,
    hash: string,
  ): Promise<InboxOutcome> {
    const inserted = await tx.query<{ message_id: string }>(
      "insert into inbox_messages (consumer_name, message_id, payload_hash) values (?, ?, ?) on conflict do nothing returning message_id",
      [consumerName, messageId, hash],
    );
    if (inserted.length === 1) return { inserted: true };
    const [stored] = await tx.query<{ payload_hash: string }>(
      "select payload_hash from inbox_messages where consumer_name = ? and message_id = ?",
      [consumerName, messageId],
    );
    if (!stored)
      throw invariantViolation(
        "the inbox row conflicted and was not there to read",
      );
    return { inserted: false, storedHash: stored.payload_hash };
  }
}
