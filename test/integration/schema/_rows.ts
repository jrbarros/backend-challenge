// Rows for the schema tests, written the way the app will write them: every column named, so a test says only what it changes.
import { Client } from 'pg';
import { uuid } from '../../support/builders';
import type { SqlClient } from '../../support/sql';

export const HASH = `v1:${'a'.repeat(64)}`;
const now = () => new Date().toISOString();

export interface WalletRow {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
}
export const walletRow = (o: Partial<WalletRow> = {}): WalletRow => ({ id: uuid(), playerId: uuid(), currency: 'BRL', balance: '0.00', version: 1, ...o });

// A wallet at 0.00 and version 1 with no entries is consistent on its own, so it commits whatever else a test does.
export async function insertWallet(sql: SqlClient, o: Partial<WalletRow> = {}): Promise<WalletRow> {
  const w = walletRow(o);
  await sql.query('insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)', [w.id, w.playerId, w.currency, w.balance, w.version]);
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
export function transactionRow(walletId: string, o: Partial<TransactionRow> = {}): TransactionRow {
  const n = uuid();
  return {
    id: uuid(), providerId: 'provider-a', externalTransactionId: `ext-${n}`, idempotencyKey: `key-${n}`, payloadHash: HASH, walletId, playerId: uuid(), roundId: 'round-1', gameId: 'game-1',
    kind: 'BET', amount: '10.00', currency: 'BRL', status: 'PENDING', failureCode: null, referenceExternalTransactionId: null, referenceTransactionId: null,
    resultBalanceAmount: null, resultBalanceCurrency: null, expiresAt: null, nextAttemptAt: null, attempts: 0, processedAt: null, ...o,
  };
}
// The columns a transaction has when it ends as PROCESSED, as REJECTED, or waits as PENDING_REFERENCE.
export const processed = (): Partial<TransactionRow> => ({ status: 'PROCESSED', processedAt: now(), resultBalanceAmount: '100.00', resultBalanceCurrency: 'BRL' });
export const rejected = (code = 'INSUFFICIENT_FUNDS'): Partial<TransactionRow> => ({ status: 'REJECTED', failureCode: code, processedAt: now(), resultBalanceAmount: '100.00', resultBalanceCurrency: 'BRL' });
export const waiting = (): Partial<TransactionRow> => ({ status: 'PENDING_REFERENCE', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), nextAttemptAt: now() });

const COLUMNS = [
  'id', 'provider_id', 'external_transaction_id', 'idempotency_key', 'payload_hash', 'wallet_id', 'player_id', 'round_id', 'game_id', 'kind', 'amount', 'currency', 'status', 'failure_code',
  'reference_external_transaction_id', 'reference_transaction_id', 'result_balance_amount', 'result_balance_currency', 'expires_at', 'next_attempt_at', 'attempts', 'processed_at',
];
const values = (r: TransactionRow) => [
  r.id, r.providerId, r.externalTransactionId, r.idempotencyKey, r.payloadHash, r.walletId, r.playerId, r.roundId, r.gameId, r.kind, r.amount, r.currency, r.status, r.failureCode,
  r.referenceExternalTransactionId, r.referenceTransactionId, r.resultBalanceAmount, r.resultBalanceCurrency, r.expiresAt, r.nextAttemptAt, r.attempts, r.processedAt,
];
const placeholders = COLUMNS.map((_, i) => `$${i + 1}`).join(', ');

export async function insertTransaction(sql: SqlClient, row: TransactionRow): Promise<TransactionRow> {
  await sql.query(`insert into wager_transactions (${COLUMNS.join(', ')}) values (${placeholders})`, values(row));
  return row;
}
// The statement of the claim: it reports whether a row went in.
export const claimTransaction = async (sql: SqlClient, row: TransactionRow): Promise<boolean> =>
  (await sql.query(`insert into wager_transactions (${COLUMNS.join(', ')}) values (${placeholders}) on conflict do nothing returning id`, values(row))).length === 1;

// One dedicated connection for a test that needs a real transaction (a pooled client would not keep BEGIN across calls).
export async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
// Runs fn inside a transaction that is always rolled back: for statements that must be accepted but must leave nothing behind.
export const rolledBack = <T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> =>
  withClient(url, async (client) => {
    await client.query('begin');
    try {
      return await fn(client);
    } finally {
      await client.query('rollback');
    }
  });
