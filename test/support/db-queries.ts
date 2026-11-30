// The reads the specs make on the app's tables (TEST-DESIGN section 3), so a spec says what it looks for and not how.
import type { SqlClient } from "./sql";

export interface LedgerRow {
  id: string;
  wallet_id: string;
  transaction_id: string;
  direction: "CREDIT" | "DEBIT";
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
  wallet_version: number;
}

export const entries = (
  sql: SqlClient,
  walletId: string,
  direction?: "DEBIT" | "CREDIT",
): Promise<LedgerRow[]> =>
  sql.query<LedgerRow>(
    "select * from wallet_ledger_entries where wallet_id = $1 and ($2::text is null or direction = $2) order by wallet_version",
    [walletId, direction ?? null],
  );

export const inboxRows = (
  sql: SqlClient,
  messageId: string,
): Promise<unknown[]> =>
  sql.query(
    "select * from inbox_messages where message_id = $1 order by consumer_name",
    [messageId],
  );

export const eventsOfType = (
  sql: SqlClient,
  eventType: string,
): Promise<unknown[]> =>
  sql.query(
    "select * from outbox_messages where event_type = $1 order by seq",
    [eventType],
  );

// The events of one type whose payload mentions the transaction: what the app wrote for that one operation.
export const eventsForTransaction = (
  sql: SqlClient,
  eventType: string,
  transactionId: string,
): Promise<unknown[]> =>
  sql.query(
    "select * from outbox_messages where event_type = $1 and payload::text like '%' || $2 || '%' order by seq",
    [eventType, transactionId],
  );

export async function pendingOutbox(sql: SqlClient): Promise<number> {
  const [row] = await sql.query<{ n: string }>(
    "select count(*) as n from outbox_messages where published_at is null and failed_at is null",
  );
  return Number(row!.n);
}

// The eventId of every event the app wrote (the outbox row id is the eventId), published or not: what the events queue must end up holding.
export async function expectedEventIds(sql: SqlClient): Promise<string[]> {
  return (
    await sql.query<{ id: string }>(
      "select id::text as id from outbox_messages order by seq",
    )
  ).map((r) => r.id);
}
