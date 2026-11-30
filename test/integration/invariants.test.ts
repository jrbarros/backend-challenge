import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { waitForPg } from "../support/compose-wait";
import {
  insertEntry,
  insertTransaction,
  insertWallet,
  openFixtureDatabase,
  seedConsistentWallet,
  type SeededWallet,
} from "../support/fixtures/ledger-seed";
import {
  assertRegisteredWalletsConsistent,
  assertSystemConsistent,
  assertWalletConsistent,
  InvariantViolation,
  registerWallet,
} from "../support/invariants";
import type { SqlClient } from "../support/sql";
import type { SuiteDatabase } from "../support/suite-database";

let db: SuiteDatabase;
beforeAll(async () => {
  await waitForPg();
  db = await openFixtureDatabase();
});
afterAll(() => db.drop());
// The system check reads every wallet: each test starts from empty tables.
beforeEach(() =>
  db.sql.query(
    "truncate wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages, message_failures",
  ),
);

const failureOf = (promise: Promise<void>): Promise<Error | undefined> =>
  promise.then(
    () => undefined,
    (e: Error) => e,
  );
const exec = (text: string, params: unknown[] = []) =>
  db.sql.query(text, params);

// Each corruption is what a bug in the app would leave behind, and the rules that must name it.
type Corrupt = (
  sql: SqlClient,
  a: SeededWallet,
  b: SeededWallet,
) => Promise<unknown>;
const corruptions: [name: string, rules: string[], corrupt: Corrupt][] = [
  [
    "balance differs from the ledger sum",
    ["balance-equals-ledger-sum"],
    (sql, a) =>
      sql.query("update wallets set balance = balance + 1 where id = $1", [
        a.walletId,
      ]),
  ],
  [
    "balance differs from the last balance_after",
    ["balance-equals-last-balance-after"],
    (sql, a) =>
      sql.query(
        "update wallet_ledger_entries set balance_before = balance_before + 1, balance_after = balance_after + 1 where id = $1",
        [a.entry.bet],
      ),
  ],
  [
    "a PROCESSED debit has no ledger entry",
    ["processed-has-one-entry"],
    async (sql, a) => {
      await sql.query("delete from wallet_ledger_entries where id = $1", [
        a.entry.bet,
      ]);
      await sql.query(
        "update wallets set balance = 1010.00, version = 2 where id = $1",
        [a.walletId],
      ); // everything else stays consistent
    },
  ],
  [
    "two entries for the same transaction and wallet",
    ["one-entry-per-transaction", "processed-has-one-entry"],
    (sql, a) =>
      insertEntry(sql, {
        walletId: a.walletId,
        transactionId: a.tx.win,
        direction: "CREDIT",
        amount: "10.00",
        before: "1000.00",
        after: "1010.00",
        version: 2,
      }),
  ],
  [
    "version chain has a hole",
    ["versions-consecutive"],
    (sql, a) =>
      sql.query("delete from wallet_ledger_entries where id = $1", [
        a.entry.win,
      ]),
  ],
  [
    "an entry breaks balance_after = balance_before ± amount",
    ["entry-arithmetic"],
    (sql, a) =>
      sql.query(
        "update wallet_ledger_entries set balance_after = balance_after + 1 where id = $1",
        [a.entry.win],
      ),
  ],
  [
    "an entry has a direction that is neither CREDIT nor DEBIT",
    ["entry-arithmetic"],
    (sql, a) =>
      sql.query(
        "update wallet_ledger_entries set direction = 'SIDEWAYS' where id = $1",
        [a.entry.win],
      ),
  ],
  [
    "a REJECTED transaction has a ledger entry",
    ["unprocessed-has-no-entry"],
    (sql, a) =>
      insertEntry(sql, {
        walletId: a.walletId,
        transactionId: a.tx.rejected,
        direction: "DEBIT",
        amount: "9999.00",
        before: "985.00",
        after: "-9014.00",
        version: 4,
      }),
  ],
  [
    "balance is negative",
    ["balance-not-negative"],
    (sql, a) =>
      sql.query("update wallets set balance = -5.00 where id = $1", [
        a.walletId,
      ]),
  ],
  [
    "the last entry does not carry the version of the wallet",
    ["versions-consecutive"],
    (sql, a) =>
      sql.query("update wallets set version = 4 where id = $1", [a.walletId]),
  ],
];

test("a consistent wallet passes both checks", async () => {
  const a = await seedConsistentWallet(db.sql);
  await seedConsistentWallet(db.sql);
  await assertWalletConsistent(db.sql, a.walletId);
  await assertSystemConsistent(db.sql);
});

test.each(corruptions)("detects: %s", async (_name, rules, corrupt) => {
  const a = await seedConsistentWallet(db.sql);
  const b = await seedConsistentWallet(db.sql);
  await assertSystemConsistent(db.sql);
  await corrupt(db.sql, a, b);

  const system = await failureOf(assertSystemConsistent(db.sql));
  expect(system).toBeInstanceOf(InvariantViolation);
  expect(system!.message).toMatch(/invariant/i);
  const own = await failureOf(assertWalletConsistent(db.sql, a.walletId));
  expect(own).toBeInstanceOf(InvariantViolation);
  for (const rule of rules) {
    expect(system!.message).toContain(rule);
    expect(own!.message).toContain(rule);
    expect(own!.message).toContain(a.walletId); // it says which wallet
  }
  await assertWalletConsistent(db.sql, b.walletId); // the other wallet is not blamed
});

test("the total of money is not conserved when entries outlive their wallet", async () => {
  const a = await seedConsistentWallet(db.sql);
  const b = await seedConsistentWallet(db.sql);
  await exec("delete from wallets where id = $1", [b.walletId]);
  const error = await failureOf(assertSystemConsistent(db.sql));
  expect(error).toBeInstanceOf(InvariantViolation);
  expect(error!.message).toContain("money-conserved");
  await assertWalletConsistent(db.sql, a.walletId); // each wallet that exists is still fine: only the system rule sees it
});

test("assertWalletConsistent refuses a wallet that does not exist", async () => {
  const error = await failureOf(
    assertWalletConsistent(db.sql, crypto.randomUUID()),
  );
  expect(error).toBeInstanceOf(InvariantViolation);
  expect(error!.message).toContain("wallet-exists");
});

test("every violation is listed, not only the first", async () => {
  const a = await seedConsistentWallet(db.sql);
  await exec("update wallets set balance = -5.00 where id = $1", [a.walletId]);
  await exec(
    "update wallet_ledger_entries set balance_after = balance_after + 1 where id = $1",
    [a.entry.win],
  );
  const error = await failureOf(assertWalletConsistent(db.sql, a.walletId));
  for (const rule of [
    "balance-not-negative",
    "balance-equals-ledger-sum",
    "entry-arithmetic",
  ])
    expect(error!.message).toContain(rule);
});

test.each(["REJECTED", "FAILED", "PENDING_REFERENCE", "PENDING"])(
  "a %s transaction that has a ledger entry is detected",
  async (status) => {
    const a = await seedConsistentWallet(db.sql);
    await exec("update wager_transactions set status = $2 where id = $1", [
      a.tx.win,
      status,
    ]);
    const error = await failureOf(assertWalletConsistent(db.sql, a.walletId));
    expect(error!.message).toContain("unprocessed-has-no-entry");
  },
);

test("a LOSS that has a ledger entry is detected, and a PROCESSED transaction of 0.00 needs none", async () => {
  const a = await seedConsistentWallet(db.sql);
  await insertTransaction(db.sql, {
    walletId: a.walletId,
    kind: "BET",
    amount: "0.00",
    status: "PROCESSED",
  });
  await assertWalletConsistent(db.sql, a.walletId);
  await exec("update wager_transactions set kind = 'LOSS' where id = $1", [
    a.tx.win,
  ]);
  const error = await failureOf(assertWalletConsistent(db.sql, a.walletId));
  expect(error!.message).toContain("unprocessed-has-no-entry");
});

test("a wallet opened with 0.00 has no entry and its first entry is version 2", async () => {
  const walletId = await insertWallet(db.sql, { balance: "0.00", version: 1 });
  await assertWalletConsistent(db.sql, walletId);
  await exec("update wallets set version = 2 where id = $1", [walletId]);
  expect(
    (await failureOf(assertWalletConsistent(db.sql, walletId)))!.message,
  ).toContain("versions-consecutive"); // no entries, so it must still be version 1

  await exec("update wallets set balance = 10.00, version = 2 where id = $1", [
    walletId,
  ]);
  const win = await insertTransaction(db.sql, {
    walletId,
    kind: "WIN",
    amount: "10.00",
    status: "PROCESSED",
  });
  const entryId = await insertEntry(db.sql, {
    walletId,
    transactionId: win,
    direction: "CREDIT",
    amount: "10.00",
    before: "0.00",
    after: "10.00",
    version: 2,
  });
  await assertWalletConsistent(db.sql, walletId);

  await exec(
    "update wallet_ledger_entries set wallet_version = 1 where id = $1",
    [entryId],
  );
  await exec("update wallets set version = 1 where id = $1", [walletId]);
  expect(
    (await failureOf(assertWalletConsistent(db.sql, walletId)))!.message,
  ).toContain("versions-consecutive"); // version 1 is for the OPENING credit
});

test("a wallet opened with 1000.00 has the OPENING credit at version 1", async () => {
  const walletId = await insertWallet(db.sql, {
    balance: "1000.00",
    version: 1,
  });
  const opening = await insertTransaction(db.sql, {
    walletId,
    kind: "OPENING",
    amount: "1000.00",
    status: "PROCESSED",
  });
  const entryId = await insertEntry(db.sql, {
    walletId,
    transactionId: opening,
    direction: "CREDIT",
    amount: "1000.00",
    before: "0.00",
    after: "1000.00",
    version: 1,
  });
  await assertWalletConsistent(db.sql, walletId);

  await exec(
    "update wallet_ledger_entries set wallet_version = 2 where id = $1",
    [entryId],
  );
  await exec("update wallets set version = 2 where id = $1", [walletId]);
  expect(
    (await failureOf(assertWalletConsistent(db.sql, walletId)))!.message,
  ).toContain("versions-consecutive"); // an OPENING credit that is not version 1
});

test("a duplicated version that hides behind a gap is detected", async () => {
  const a = await seedConsistentWallet(db.sql);
  await insertEntry(db.sql, {
    walletId: a.walletId,
    transactionId: a.tx.win,
    direction: "CREDIT",
    amount: "10.00",
    before: "1000.00",
    after: "1010.00",
    version: 2,
  });
  await exec(
    "update wallet_ledger_entries set wallet_version = 4 where id = $1",
    [a.entry.bet],
  );
  await exec("update wallets set version = 4 where id = $1", [a.walletId]);
  // versions 1, 2, 2, 4: four entries, a range of four, and still not a chain
  const error = await failureOf(assertWalletConsistent(db.sql, a.walletId));
  expect(error!.message).toContain("versions-consecutive");
});

test("a long list is cut to 20 lines and says how many more there are", async () => {
  for (let i = 0; i < 25; i++)
    await insertWallet(db.sql, { balance: "-1.00", version: 1 }); // three rules fail for each, plus the system rule: 76
  const error = await failureOf(assertSystemConsistent(db.sql));
  const lines = error!.message.split("\n");
  expect(lines.filter((l) => l.startsWith("  - "))).toHaveLength(20);
  expect(lines.at(-1)).toBe("  ... and 56 more");
});

test("assertWalletConsistent says what it found: wallet, rule and the numbers", async () => {
  const a = await seedConsistentWallet(db.sql);
  await exec("update wallets set balance = 990.00 where id = $1", [a.walletId]);
  const error = await failureOf(assertWalletConsistent(db.sql, a.walletId));
  expect(error!.message).toMatch(
    /balance-equals-ledger-sum: wallet .* balance 990\.00, ledger credits - debits 985\.00/,
  );
});

test("a registered wallet that does not exist is a violation, not a pass", async () => {
  registerWallet(db.sql, crypto.randomUUID());
  const error = await failureOf(assertRegisteredWalletsConsistent());
  expect(error!.message).toContain("wallet-exists");
});

test("registered wallets are checked together, and the registry is emptied by the check", async () => {
  const a = await seedConsistentWallet(db.sql);
  const b = await seedConsistentWallet(db.sql);
  registerWallet(db.sql, a.walletId);
  registerWallet(db.sql, b.walletId);
  await assertRegisteredWalletsConsistent();

  await exec("update wallets set balance = balance + 1 where id in ($1, $2)", [
    a.walletId,
    b.walletId,
  ]);
  registerWallet(db.sql, a.walletId);
  registerWallet(db.sql, b.walletId);
  const error = await failureOf(assertRegisteredWalletsConsistent());
  expect(error).toBeInstanceOf(InvariantViolation);
  expect(error!.message).toContain(a.walletId);
  expect(error!.message).toContain(b.walletId); // the second one is not skipped because the first failed
  await assertRegisteredWalletsConsistent(); // emptied: nothing left to fail again, so the preload hook does not fail the next test
});

const probe = `${import.meta.dir}/../support/fixtures/hook-probe.fixture.ts`;
const runProbe = (corrupt: boolean) => {
  const r = Bun.spawnSync(
    [process.execPath, "test", "--timeout", "30000", probe],
    {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, PROBE_CORRUPT: corrupt ? "1" : "0" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
  };
};

test("the preload hook checks the wallets a test registered when the test ends", () => {
  const clean = runProbe(false);
  expect(clean.out).toMatch(/1 pass/);
  expect(clean.code).toBe(0);
  const broken = runProbe(true);
  expect(broken.code).not.toBe(0);
  expect(broken.out).toMatch(/invariant violated/i);
  expect(broken.out).toMatch(/1 fail/);
});
