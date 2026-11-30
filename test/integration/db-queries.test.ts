import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { waitForPg } from "../support/compose-wait";
import {
  entries,
  eventsForTransaction,
  eventsOfType,
  expectedEventIds,
  inboxRows,
  pendingOutbox,
} from "../support/db-queries";
import {
  openFixtureDatabase,
  seedConsistentWallet,
} from "../support/fixtures/ledger-seed";
import type { SuiteDatabase } from "../support/suite-database";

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

const outbox = (
  id: string,
  eventType: string,
  o: { published?: boolean; failed?: boolean } = {},
) =>
  db.sql.query(
    `insert into outbox_messages(id, aggregate_id, event_type, payload, published_at, failed_at)
     values ($1, $2, $3, '{}'::jsonb, case when $4::boolean then now() end, case when $5::boolean then now() end)`,
    [
      id,
      crypto.randomUUID(),
      eventType,
      o.published ?? false,
      o.failed ?? false,
    ],
  );

test("entries returns the ledger rows of one wallet in version order, optionally one direction only", async () => {
  const a = await seedConsistentWallet(db.sql);
  await seedConsistentWallet(db.sql); // another wallet's rows stay out
  const all = await entries(db.sql, a.walletId);
  expect(all.map((e) => e.wallet_version)).toEqual([1, 2, 3]);
  expect(all.map((e) => e.direction)).toEqual(["CREDIT", "CREDIT", "DEBIT"]);
  expect(all[2]).toMatchObject({
    id: a.entry.bet,
    wallet_id: a.walletId,
    transaction_id: a.tx.bet,
    amount: "25.00",
    balance_before: "1010.00",
    balance_after: "985.00",
  });
  expect((await entries(db.sql, a.walletId, "DEBIT")).map((e) => e.id)).toEqual(
    [a.entry.bet],
  );
  expect(
    (await entries(db.sql, a.walletId, "CREDIT")).map((e) => e.wallet_version),
  ).toEqual([1, 2]);
});

test("inboxRows returns the rows of one message id", async () => {
  await db.sql.query(
    "insert into inbox_messages(consumer_name, message_id, payload_hash) values ('wager', 'msg-1', 'h1'), ('other', 'msg-1', 'h2'), ('wager', 'msg-2', 'h3')",
  );
  const rows = (await inboxRows(db.sql, "msg-1")) as {
    consumer_name: string;
    payload_hash: string;
  }[];
  expect(rows.map((r) => r.consumer_name)).toEqual(["other", "wager"]); // by consumer name, not by insertion order
  expect(await inboxRows(db.sql, "msg-404")).toEqual([]);
});

test("eventsOfType returns the outbox rows of one type, oldest first", async () => {
  const [e1, e2, e3] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  await outbox(e1, "WalletBalanceChanged");
  await outbox(e2, "WagerTransactionProcessed");
  await outbox(e3, "WalletBalanceChanged");
  const rows = (await eventsOfType(db.sql, "WalletBalanceChanged")) as {
    id: string;
  }[];
  expect(rows.map((r) => r.id)).toEqual([e1, e3]);
  expect(await eventsOfType(db.sql, "Nothing")).toEqual([]);
});

test("pendingOutbox counts the rows that are neither published nor failed", async () => {
  expect(await pendingOutbox(db.sql)).toBe(0);
  await outbox(crypto.randomUUID(), "A");
  await outbox(crypto.randomUUID(), "A");
  await outbox(crypto.randomUUID(), "A", { published: true });
  await outbox(crypto.randomUUID(), "A", { failed: true });
  expect(await pendingOutbox(db.sql)).toBe(2);
});

test("expectedEventIds lists the id of every outbox row, published or not, in order", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await outbox(ids[0]!, "A", { published: true });
  await outbox(ids[1]!, "B");
  await outbox(ids[2]!, "C", { failed: true });
  expect(await expectedEventIds(db.sql)).toEqual(ids);
});

test("eventsForTransaction returns the outbox rows of one type that mention one transaction, oldest first", async () => {
  const [t1, t2] = [crypto.randomUUID(), crypto.randomUUID()];
  const row = (id: string, type: string, transactionId: string) =>
    db.sql.query(
      "insert into outbox_messages(id, aggregate_id, event_type, payload) values ($1, $2, $3, $4::jsonb)",
      [
        id,
        crypto.randomUUID(),
        type,
        JSON.stringify({ eventId: id, data: { transactionId } }),
      ],
    );
  const [a, b, c, d] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  await row(a, "WalletBalanceChanged", t1);
  await row(b, "WagerTransactionProcessed", t1);
  await row(c, "WalletBalanceChanged", t2);
  await row(d, "WalletBalanceChanged", t1);
  expect(
    (
      (await eventsForTransaction(db.sql, "WalletBalanceChanged", t1)) as {
        id: string;
      }[]
    ).map((r) => r.id),
  ).toEqual([a, d]);
  expect(
    (
      (await eventsForTransaction(db.sql, "WalletBalanceChanged", t2)) as {
        id: string;
      }[]
    ).map((r) => r.id),
  ).toEqual([c]);
  expect(
    await eventsForTransaction(db.sql, "WagerTransactionRejected", t1),
  ).toEqual([]);
});
