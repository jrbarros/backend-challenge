// Rows for the fixture schema (migrations/002-invariants-schema.sql): a consistent wallet, and the pieces tests use to corrupt one.
import { TEST_ADMIN_URL } from "../compose-wait";
import type { SqlClient } from "../sql";
import { createSuiteDatabase, sqlFilesRunner } from "../suite-database";

export const FIXTURE_MIGRATIONS = `${import.meta.dir}/migrations`;
export const openFixtureDatabase = () =>
  createSuiteDatabase({
    adminUrl: TEST_ADMIN_URL,
    migrationsDir: FIXTURE_MIGRATIONS,
    runMigrations: sqlFilesRunner(FIXTURE_MIGRATIONS),
  });

const uuid = () => crypto.randomUUID();

export async function insertWallet(
  sql: SqlClient,
  w: { id?: string; balance: string; version: number },
): Promise<string> {
  const id = w.id ?? uuid();
  await sql.query(
    "insert into wallets(id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)",
    [id, uuid(), "BRL", w.balance, w.version],
  );
  return id;
}

export async function insertTransaction(
  sql: SqlClient,
  t: { walletId: string; kind: string; amount: string; status: string },
): Promise<string> {
  const id = uuid();
  await sql.query(
    `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status)
     values ($1, 'provider-a', $2, $3, $4, $5, $6, 'BRL', $7)`,
    [
      id,
      `ext-${id}`,
      `provider-a:ext-${id}`,
      t.walletId,
      t.kind,
      t.amount,
      t.status,
    ],
  );
  return id;
}

export async function insertEntry(
  sql: SqlClient,
  e: {
    walletId: string;
    transactionId: string;
    direction: string;
    amount: string;
    before: string;
    after: string;
    version: number;
  },
): Promise<string> {
  const id = uuid();
  await sql.query(
    `insert into wallet_ledger_entries(id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version)
     values ($1, $2, $3, $4, $5, 'BRL', $6, $7, $8)`,
    [
      id,
      e.walletId,
      e.transactionId,
      e.direction,
      e.amount,
      e.before,
      e.after,
      e.version,
    ],
  );
  return id;
}

export interface SeededWallet {
  walletId: string;
  tx: {
    opening: string;
    win: string;
    bet: string;
    loss: string;
    rejected: string;
    pending: string;
  };
  entry: { opening: string; win: string; bet: string };
}

// Opened with 1000.00 (OPENING credit, version 1), a WIN of 10.00 (version 2), a BET of 25.00 (version 3): 985.00 at version 3.
// Also a LOSS, a REJECTED BET and a PENDING_REFERENCE REFUND, none of which has a ledger entry.
export async function seedConsistentWallet(
  sql: SqlClient,
): Promise<SeededWallet> {
  const walletId = await insertWallet(sql, { balance: "985.00", version: 3 });
  const tx = {
    opening: await insertTransaction(sql, {
      walletId,
      kind: "OPENING",
      amount: "1000.00",
      status: "PROCESSED",
    }),
    win: await insertTransaction(sql, {
      walletId,
      kind: "WIN",
      amount: "10.00",
      status: "PROCESSED",
    }),
    bet: await insertTransaction(sql, {
      walletId,
      kind: "BET",
      amount: "25.00",
      status: "PROCESSED",
    }),
    loss: await insertTransaction(sql, {
      walletId,
      kind: "LOSS",
      amount: "5.00",
      status: "PROCESSED",
    }),
    rejected: await insertTransaction(sql, {
      walletId,
      kind: "BET",
      amount: "9999.00",
      status: "REJECTED",
    }),
    pending: await insertTransaction(sql, {
      walletId,
      kind: "REFUND",
      amount: "1.00",
      status: "PENDING_REFERENCE",
    }),
  };
  const entry = {
    opening: await insertEntry(sql, {
      walletId,
      transactionId: tx.opening,
      direction: "CREDIT",
      amount: "1000.00",
      before: "0.00",
      after: "1000.00",
      version: 1,
    }),
    win: await insertEntry(sql, {
      walletId,
      transactionId: tx.win,
      direction: "CREDIT",
      amount: "10.00",
      before: "1000.00",
      after: "1010.00",
      version: 2,
    }),
    bet: await insertEntry(sql, {
      walletId,
      transactionId: tx.bet,
      direction: "DEBIT",
      amount: "25.00",
      before: "1010.00",
      after: "985.00",
      version: 3,
    }),
  };
  return { walletId, tx, entry };
}
