import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { waitForPg } from "../../support/compose-wait";
import {
  insertEntry,
  insertTransaction,
  insertWallet,
  openFixtureDatabase,
} from "../../support/fixtures/ledger-seed";
import { OutcomeLedger } from "../../support/outcome-ledger";
import type { SuiteDatabase } from "../../support/suite-database";
import type { SqlClient } from "../../support/sql";
import { reconcileRun } from "./reconcile";

let db: SuiteDatabase;
beforeAll(async () => {
  await waitForPg();
  db = await openFixtureDatabase();
});
afterAll(() => db.drop());
beforeEach(() =>
  db.sql.query(
    "truncate wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages, message_failures",
  ),
);

// A wallet opened with 1000.00, then a BET of 25.00 and a WIN of 10.00 applied by "the system" (the rows) and promised to "the client" (the ledger).
async function run() {
  const walletId = await insertWallet(db.sql, {
    balance: "985.00",
    version: 3,
  });
  const opening = await insertTransaction(db.sql, {
    walletId,
    kind: "OPENING",
    amount: "1000.00",
    status: "PROCESSED",
  });
  const bet = await insertTransaction(db.sql, {
    walletId,
    kind: "BET",
    amount: "25.00",
    status: "PROCESSED",
  });
  const win = await insertTransaction(db.sql, {
    walletId,
    kind: "WIN",
    amount: "10.00",
    status: "PROCESSED",
  });
  await insertEntry(db.sql, {
    walletId,
    transactionId: opening,
    direction: "CREDIT",
    amount: "1000.00",
    before: "0.00",
    after: "1000.00",
    version: 1,
  });
  await insertEntry(db.sql, {
    walletId,
    transactionId: bet,
    direction: "DEBIT",
    amount: "25.00",
    before: "1000.00",
    after: "975.00",
    version: 2,
  });
  await insertEntry(db.sql, {
    walletId,
    transactionId: win,
    direction: "CREDIT",
    amount: "10.00",
    before: "975.00",
    after: "985.00",
    version: 3,
  });
  const outcomes = new OutcomeLedger();
  const key = async (transactionId: string) =>
    (
      await db.sql.query<{ idempotency_key: string }>(
        "select idempotency_key from wager_transactions where id = $1",
        [transactionId],
      )
    )[0]!.idempotency_key;
  outcomes.record({
    key: await key(bet),
    walletId,
    kind: "BET",
    amount: "25.00",
    status: 201,
    transactionId: bet,
  });
  outcomes.record({
    key: await key(win),
    walletId,
    kind: "WIN",
    amount: "10.00",
    status: 201,
    transactionId: win,
  });
  return {
    walletId,
    opening,
    bet,
    win,
    outcomes,
    initial: new Map([[walletId, "1000.00"]]),
    key,
  };
}
const rules = (r: Awaited<ReturnType<typeof reconcileRun>>) =>
  r.divergences.map((d) => d.rule);

test("reconcileRun passes on a consistent fixture", async () => {
  const { outcomes, initial } = await run();
  expect(await reconcileRun(db.sql, outcomes, initial)).toEqual({
    ok: true,
    wallets: 1,
    divergences: [],
  });
});

test("replays are not counted as effects in the expected balance", async () => {
  const { outcomes, initial, bet, walletId, key } = await run();
  for (let i = 0; i < 5; i++)
    outcomes.record({
      key: await key(bet),
      walletId,
      kind: "BET",
      amount: "25.00",
      status: 200,
      transactionId: bet,
      replay: true,
    });
  expect((await reconcileRun(db.sql, outcomes, initial)).ok).toBe(true);
});

test("a request that was never answered with a success, a 422 and a 503 have no effect to find", async () => {
  const { outcomes, initial, walletId } = await run();
  outcomes.record({
    key: "k-422",
    walletId,
    kind: "BET",
    amount: "9999.00",
    status: 422,
  });
  outcomes.record({
    key: "k-503",
    walletId,
    kind: "BET",
    amount: "5.00",
    status: 503,
  });
  expect((await reconcileRun(db.sql, outcomes, initial)).ok).toBe(true);
});

test.each([
  [
    "a duplicated effect",
    "balance-matches-record",
    async (r: Awaited<ReturnType<typeof run>>) => {
      // the system applied the BET twice, with a transaction and an entry of its own, and the client was promised it once
      const again = await insertTransaction(db.sql, {
        walletId: r.walletId,
        kind: "BET",
        amount: "25.00",
        status: "PROCESSED",
      });
      await insertEntry(db.sql, {
        walletId: r.walletId,
        transactionId: again,
        direction: "DEBIT",
        amount: "25.00",
        before: "985.00",
        after: "960.00",
        version: 4,
      });
      await db.sql.query(
        "update wallets set balance = 960.00, version = 4 where id = $1",
        [r.walletId],
      );
    },
  ],
  [
    "a lost effect",
    "balance-matches-record",
    async (r: Awaited<ReturnType<typeof run>>) => {
      // the client was promised a WIN that the system does not have
      await db.sql.query(
        "delete from wallet_ledger_entries where transaction_id = $1",
        [r.win],
      );
      await db.sql.query("delete from wager_transactions where id = $1", [
        r.win,
      ]);
      await db.sql.query(
        "update wallets set balance = 975.00, version = 2 where id = $1",
        [r.walletId],
      );
    },
  ],
  [
    "a wrong balance",
    "ledger-sum-matches-balance",
    async (r: Awaited<ReturnType<typeof run>>) =>
      void (await db.sql.query(
        "update wallets set balance = balance + 1 where id = $1",
        [r.walletId],
      )),
  ],
  [
    "two transactions for one key",
    "one-transaction-per-key",
    async (r: Awaited<ReturnType<typeof run>>) => {
      await db.sql.query(
        `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status)
         select gen_random_uuid(), provider_id, external_transaction_id || '-again', idempotency_key, wallet_id, kind, 0, currency, 'REJECTED' from wager_transactions where id = $1`,
        [r.bet],
      );
    },
  ],
  [
    "entries that outlive their wallet",
    "money-conserved",
    async (r: Awaited<ReturnType<typeof run>>) =>
      void (await db.sql.query("delete from wallets where id = $1", [
        r.walletId,
      ])),
  ],
  [
    "a broken ledger chain",
    "invariants",
    async (r: Awaited<ReturnType<typeof run>>) =>
      void (await db.sql.query(
        "delete from wallet_ledger_entries where transaction_id = $1",
        [r.bet],
      )),
  ],
])("reconcileRun detects %s", async (_name, rule, corrupt) => {
  const r = await run();
  await corrupt(r);
  const result = await reconcileRun(db.sql, r.outcomes, r.initial);
  expect(result.ok).toBe(false);
  expect(rules(result)).toContain(rule);
  for (const d of result.divergences)
    expect(d.detail.length).toBeGreaterThan(0);
});

test("a divergence about one wallet names it, and the numbers are in the detail", async () => {
  const r = await run();
  await db.sql.query("update wallets set balance = balance + 1 where id = $1", [
    r.walletId,
  ]);
  const { divergences } = await reconcileRun(db.sql, r.outcomes, r.initial);
  const balance = divergences.find((d) => d.rule === "balance-matches-record")!;
  expect(balance.walletId).toBe(r.walletId);
  expect(balance.detail).toMatch(/986(\.00)?.*985(\.00)?/); // what the system has, then what the client was promised
  const ledger = divergences.find(
    (d) => d.rule === "ledger-sum-matches-balance",
  )!;
  expect(ledger.walletId).toBe(r.walletId);
  expect(ledger.detail).toMatch(/985(\.00)?.*986(\.00)?/); // what the ledger says, then the balance
});

test("amounts are compared as numbers, not as text: a column with more places is the same money", async () => {
  const r = await run();
  await db.sql.query(
    "alter table wallets alter column balance type numeric(20, 4)",
  );
  expect((await reconcileRun(db.sql, r.outcomes, r.initial)).ok).toBe(true);
  await db.sql.query(
    "alter table wallets alter column balance type numeric(20, 2)",
  );
});

test("a wallet the client knows and the system does not is a divergence, and the count of wallets is the count of the client", async () => {
  const r = await run();
  const ghost = crypto.randomUUID();
  r.initial.set(ghost, "5.00");
  const result = await reconcileRun(db.sql, r.outcomes, r.initial);
  expect(result.wallets).toBe(2);
  const missing = result.divergences.find((d) => d.rule === "wallet-exists")!;
  expect([missing.walletId, missing.detail]).toEqual([
    ghost,
    expect.stringContaining("5.00"),
  ]);
});

test("a key with two transactions is named, with how many", async () => {
  const r = await run();
  await db.sql.query(
    `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status)
     select gen_random_uuid(), provider_id, external_transaction_id || '-again', idempotency_key, wallet_id, kind, 0, currency, 'REJECTED' from wager_transactions where id = $1`,
    [r.bet],
  );
  const divergence = (
    await reconcileRun(db.sql, r.outcomes, r.initial)
  ).divergences.find((d) => d.rule === "one-transaction-per-key")!;
  expect(divergence.detail).toContain(await r.key(r.bet));
  expect(divergence.detail).toContain("has 2 transactions");
});

test("money that left with its wallet is told in numbers: what the balances add up to, then what the ledger moved", async () => {
  const r = await run();
  await db.sql.query("delete from wallets where id = $1", [r.walletId]);
  const divergence = (
    await reconcileRun(db.sql, r.outcomes, r.initial)
  ).divergences.find((d) => d.rule === "money-conserved")!;
  expect(divergence.detail).toMatch(/add up to 0\b.*moved 985(\.00)?/);
});

test("a wallet with no entry at all, opened with nothing, is consistent", async () => {
  const walletId = await insertWallet(db.sql, { balance: "0.00", version: 1 });
  expect(
    await reconcileRun(
      db.sql,
      new OutcomeLedger(),
      new Map([[walletId, "0.00"]]),
    ),
  ).toMatchObject({ ok: true, wallets: 1 });
});

test("with no wallets at all the run is consistent and empty", async () => {
  expect(await reconcileRun(db.sql, new OutcomeLedger(), new Map())).toEqual({
    ok: true,
    wallets: 0,
    divergences: [],
  });
});

test("a failure of the database is thrown, not reported as a divergence of the system", async () => {
  const r = await run();
  let asked = 0;
  const flaky: SqlClient = {
    ...db.sql,
    query: (text, params) =>
      ++asked > 3
        ? Promise.reject(new Error("connection lost"))
        : db.sql.query(text, params),
  }; // after its own three queries: the invariants
  await expect(reconcileRun(flaky, r.outcomes, r.initial)).rejects.toThrow(
    "connection lost",
  );
  expect(asked).toBeGreaterThan(3);
});
