// Rows for the schema tests, written the way the app will write them: every column named, so a test says only what it changes.
import { Client } from "pg";
import { uuid } from "../../support/builders";
import type { SqlClient } from "../../support/sql";

export const HASH = `v1:${"a".repeat(64)}`;
const now = () => new Date().toISOString();

export interface WalletRow {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
}
export const walletRow = (o: Partial<WalletRow> = {}): WalletRow => ({
  id: uuid(),
  playerId: uuid(),
  currency: "BRL",
  balance: "0.00",
  version: 1,
  ...o,
});

// A wallet at 0.00 and version 1 with no entries is consistent on its own, so it commits whatever else a test does.
export async function insertWallet(
  sql: SqlClient,
  o: Partial<WalletRow> = {},
): Promise<WalletRow> {
  const w = walletRow(o);
  await sql.query(
    "insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)",
    [w.id, w.playerId, w.currency, w.balance, w.version],
  );
  return w;
}

export interface TransactionRow {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  status: string;
  failureCode: string | null;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  resultBalanceAmount: string | null;
  resultBalanceCurrency: string | null;
  expiresAt: string | null;
  nextAttemptAt: string | null;
  attempts: number;
  processedAt: string | null;
}

// A valid PENDING BET of 10.00; the overrides say what the test is about.
export function transactionRow(
  walletId: string,
  o: Partial<TransactionRow> = {},
): TransactionRow {
  const n = uuid();
  return {
    id: uuid(),
    providerId: "provider-a",
    externalTransactionId: `ext-${n}`,
    idempotencyKey: `key-${n}`,
    payloadHash: HASH,
    walletId,
    playerId: uuid(),
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET",
    amount: "10.00",
    currency: "BRL",
    status: "PENDING",
    failureCode: null,
    referenceExternalTransactionId: null,
    referenceTransactionId: null,
    resultBalanceAmount: null,
    resultBalanceCurrency: null,
    expiresAt: null,
    nextAttemptAt: null,
    attempts: 0,
    processedAt: null,
    ...o,
  };
}
// The columns a transaction has when it ends as PROCESSED, as REJECTED, or waits as PENDING_REFERENCE.
export const processed = (): Partial<TransactionRow> => ({
  status: "PROCESSED",
  processedAt: now(),
  resultBalanceAmount: "100.00",
  resultBalanceCurrency: "BRL",
});
export const rejected = (
  code = "INSUFFICIENT_FUNDS",
): Partial<TransactionRow> => ({
  status: "REJECTED",
  failureCode: code,
  processedAt: now(),
  resultBalanceAmount: "100.00",
  resultBalanceCurrency: "BRL",
});
export const waiting = (): Partial<TransactionRow> => ({
  status: "PENDING_REFERENCE",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  nextAttemptAt: now(),
});

const COLUMNS = [
  "id",
  "provider_id",
  "external_transaction_id",
  "idempotency_key",
  "payload_hash",
  "wallet_id",
  "player_id",
  "round_id",
  "game_id",
  "kind",
  "amount",
  "currency",
  "status",
  "failure_code",
  "reference_external_transaction_id",
  "reference_transaction_id",
  "result_balance_amount",
  "result_balance_currency",
  "expires_at",
  "next_attempt_at",
  "attempts",
  "processed_at",
];
const values = (r: TransactionRow) => [
  r.id,
  r.providerId,
  r.externalTransactionId,
  r.idempotencyKey,
  r.payloadHash,
  r.walletId,
  r.playerId,
  r.roundId,
  r.gameId,
  r.kind,
  r.amount,
  r.currency,
  r.status,
  r.failureCode,
  r.referenceExternalTransactionId,
  r.referenceTransactionId,
  r.resultBalanceAmount,
  r.resultBalanceCurrency,
  r.expiresAt,
  r.nextAttemptAt,
  r.attempts,
  r.processedAt,
];
const placeholders = COLUMNS.map((_, i) => `$${i + 1}`).join(", ");

export async function insertTransaction(
  sql: SqlClient,
  row: TransactionRow,
): Promise<TransactionRow> {
  await sql.query(
    `insert into wager_transactions (${COLUMNS.join(", ")}) values (${placeholders})`,
    values(row),
  );
  return row;
}
// The statement of the claim: it reports whether a row went in.
export const claimTransaction = async (
  sql: SqlClient,
  row: TransactionRow,
): Promise<boolean> =>
  (
    await sql.query(
      `insert into wager_transactions (${COLUMNS.join(", ")}) values (${placeholders}) on conflict do nothing returning id`,
      values(row),
    )
  ).length === 1;

// One dedicated connection for a test that needs a real transaction (a pooled client would not keep BEGIN across calls).
export async function withClient<T>(
  url: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
// Runs fn inside a transaction that is always rolled back: for statements that must be accepted but must leave nothing behind.
export const rolledBack = <T>(
  url: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> =>
  withClient(url, async (client) => {
    await client.query("begin");
    try {
      return await fn(client);
    } finally {
      await client.query("rollback");
    }
  });

// A pg Client seen as the SqlClient the helpers take, for work that has to happen inside one explicit transaction.
export const asSql = (client: Client): SqlClient => ({
  query: async (text, params) => (await client.query(text, params)).rows,
  close: async () => {},
});

export interface LedgerRow {
  id: string;
  walletId: string;
  transactionId: string;
  direction: string;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
  walletVersion: number;
}
// A valid DEBIT of 10.00 from 100.00 at version 2; the overrides say what the test is about.
export const ledgerRow = (
  walletId: string,
  transactionId: string,
  o: Partial<LedgerRow> = {},
): LedgerRow => ({
  id: uuid(),
  walletId,
  transactionId,
  direction: "DEBIT",
  amount: "10.00",
  currency: "BRL",
  balanceBefore: "100.00",
  balanceAfter: "90.00",
  walletVersion: 2,
  ...o,
});
export const insertLedger = (
  sql: SqlClient,
  r: LedgerRow,
): Promise<unknown[]> =>
  sql.query(
    "insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    [
      r.id,
      r.walletId,
      r.transactionId,
      r.direction,
      r.amount,
      r.currency,
      r.balanceBefore,
      r.balanceAfter,
      r.walletVersion,
    ],
  );

// A wallet opened with 100.00 that then took one BET of 10.00, written the way the service writes it and committed together: the OPENING
// credit at version 1 and the DEBIT at version 2, the wallet at 90.00 and version 2. It satisfies every rule of the schema, the deferred
// balance check included, so a test can start from it whatever migrations exist.
export async function seedWalletWithBet(url: string): Promise<{
  wallet: WalletRow;
  opening: TransactionRow;
  bet: TransactionRow;
  openingEntry: LedgerRow;
  betEntry: LedgerRow;
}> {
  const wallet = walletRow({ balance: "90.00", version: 2 });
  return withClient(url, async (client) => {
    const sql = asSql(client);
    await client.query("begin");
    await sql.query(
      "insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)",
      [
        wallet.id,
        wallet.playerId,
        wallet.currency,
        wallet.balance,
        wallet.version,
      ],
    );
    const opening = await insertTransaction(
      sql,
      transactionRow(wallet.id, {
        providerId: "internal",
        externalTransactionId: `opening:${wallet.id}`,
        idempotencyKey: `opening:${wallet.id}`,
        playerId: wallet.playerId,
        kind: "OPENING",
        amount: "100.00",
        roundId: "opening",
        gameId: "opening",
        ...processed(),
        resultBalanceAmount: "100.00",
      }),
    );
    const openingEntry = ledgerRow(wallet.id, opening.id, {
      direction: "CREDIT",
      amount: "100.00",
      balanceBefore: "0.00",
      balanceAfter: "100.00",
      walletVersion: 1,
    });
    await insertLedger(sql, openingEntry);
    const bet = await insertTransaction(
      sql,
      transactionRow(wallet.id, {
        playerId: wallet.playerId,
        ...processed(),
        resultBalanceAmount: "90.00",
      }),
    );
    const betEntry = ledgerRow(wallet.id, bet.id);
    await insertLedger(sql, betEntry);
    await client.query("commit");
    return { wallet, opening, bet, openingEntry, betEntry };
  });
}

export interface OutboxRow {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  attempts: number;
  publishedAt: string | null;
  failedAt: string | null;
}
export const outboxRow = (o: Partial<OutboxRow> = {}): OutboxRow => {
  const id = o.id ?? uuid();
  return {
    id,
    aggregateId: uuid(),
    eventType: "WalletBalanceChanged",
    payload: { eventId: id, version: 1 },
    attempts: 0,
    publishedAt: null,
    failedAt: null,
    ...o,
  };
};
export async function insertOutbox(
  sql: SqlClient,
  o: Partial<OutboxRow> = {},
): Promise<OutboxRow> {
  const r = outboxRow(o);
  await sql.query(
    "insert into outbox_messages (id, aggregate_id, event_type, payload, attempts, published_at, failed_at) values ($1, $2, $3, $4::jsonb, $5, $6, $7)",
    [
      r.id,
      r.aggregateId,
      r.eventType,
      JSON.stringify(r.payload),
      r.attempts,
      r.publishedAt,
      r.failedAt,
    ],
  );
  return r;
}
export const insertInbox = (
  sql: SqlClient,
  consumer: string,
  messageId: string,
  hash = HASH,
): Promise<unknown[]> =>
  sql.query(
    "insert into inbox_messages (consumer_name, message_id, payload_hash) values ($1, $2, $3)",
    [consumer, messageId, hash],
  );
