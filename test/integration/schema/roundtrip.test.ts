// The migrations go both ways (I-1.1) and refuse to throw away financial data on the way back (I-1.11).
import { afterAll, beforeAll, expect } from "bun:test";
import { migrate } from "../../../src/database/migrator";
import { APP_ROLE_PASSWORD } from "../../support/app-role";
import { catalogFingerprint } from "../../support/catalog-fingerprint";
import { needs } from "../../support/caps";
import { waitForPg } from "../../support/compose-wait";
import { uuid } from "../../support/builders";
import { emptyDatabase, expectSqlError } from "./_db";
import { insertOutbox, insertWallet, seedWalletWithBet } from "./_rows";

type TestDatabase = Awaited<ReturnType<typeof emptyDatabase>>;
const databases: TestDatabase[] = [];
beforeAll(() => waitForPg());
afterAll(() => Promise.all(databases.map((d) => d.drop())));
const database = async () => {
  const db = await emptyDatabase();
  databases.push(db);
  return db;
};
const up = (db: TestDatabase, steps?: number) =>
  migrate({
    databaseUrl: db.url,
    direction: "up",
    steps,
    appRolePassword: APP_ROLE_PASSWORD,
  });
const down = (db: TestDatabase, steps?: number | "all") =>
  migrate({ databaseUrl: db.url, direction: "down", steps });
const applied = async (db: TestDatabase) =>
  (
    await db.sql.query<{ version: string }>(
      "select version from schema_migrations order by version",
    )
  ).map((r) => r.version);

needs("schema")(
  "up, down all and up again give the same catalog, and down all leaves the catalog of an empty database",
  async () => {
    const [db, blank] = [await database(), await database()];
    await up(db);
    const first = await catalogFingerprint(db.sql);
    // it sees each kind of object (a list of what is missing, so a failure does not print the whole fingerprint)
    const seen = [
      '"wallet_ledger_entries"',
      "uq_tx_single_reversal",
      "trg_wallets_match_ledger",
      "assert_wallet_matches_ledger",
      '["wallets","UPDATE"]',
    ];
    expect(seen.filter((thing) => !first.text.includes(thing))).toEqual([]);
    await down(db, "all");
    expect((await catalogFingerprint(db.sql)).hash).toBe(
      (await catalogFingerprint(blank.sql)).hash,
    );
    await up(db);
    expect((await catalogFingerprint(db.sql)).hash).toBe(first.hash);
  },
);

// The test of the test: if a column, an index, a trigger, a function or a grant could change without the fingerprint noticing, the round trip above would prove nothing.
const tamper: [string, string][] = [
  ["a column added", "alter table wallets add column sneaky int"],
  [
    "a constraint dropped",
    "alter table wallets drop constraint ck_wallet_version",
  ],
  ["an index dropped", "drop index ix_tx_pending_due"],
  [
    "a trigger dropped",
    "drop trigger trg_outbox_no_truncate on outbox_messages",
  ],
  [
    "a function body changed",
    `create or replace function outbox_guard() returns trigger language plpgsql set search_path = pg_catalog, public as $$ begin return null; end $$`,
  ],
  ["a grant revoked", "revoke select on wallets from wagering_app"],
];
for (const [name, statement] of tamper) {
  needs("schema")(`the fingerprint changes when ${name}`, async () => {
    const db = await database();
    await up(db);
    const before = await catalogFingerprint(db.sql);
    await db.sql.query(statement);
    expect((await catalogFingerprint(db.sql)).hash).not.toBe(before.hash);
  });
}

needs("schema")(
  "down refuses to drop wallets and transactions that hold rows, and changes nothing",
  async () => {
    const db = await database();
    await up(db, 1); // only the first migration, so it is the one `down` meets
    const wallet = await insertWallet(db.sql);
    const before = (await catalogFingerprint(db.sql)).hash;
    const failure = down(db);
    await expect(failure).rejects.toThrow(/financial data/);
    await expectSqlError(failure, { code: "55000" });
    expect((await catalogFingerprint(db.sql)).hash).toBe(before);
    expect(
      await db.sql.query("select id from wallets where id = $1", [wallet.id]),
    ).toHaveLength(1);
    expect(await applied(db)).toEqual(["0001"]);
    await db.sql.query("delete from wallets where id = $1", [wallet.id]); // nothing refers to it: the data is gone by hand, and now the down is allowed
    expect((await down(db)).reverted).toEqual([
      "0001_wallets_and_transactions",
    ]);
  },
);

needs("schema")(
  "down all stops at the ledger when it holds rows, with everything before it reverted and nothing lost",
  async () => {
    const db = await database();
    await up(db);
    const { wallet } = await seedWalletWithBet(db.url);
    const failure = down(db, "all");
    await expect(failure).rejects.toThrow(/wallet_ledger_entries/);
    expect(await applied(db)).toEqual(["0001", "0002"]); // 0006, 0005, 0004 and 0003 went back, 0002 refused
    expect(
      await db.sql.query(
        "select id from wallet_ledger_entries where wallet_id = $1",
        [wallet.id],
      ),
    ).toHaveLength(2);
    expect(
      (
        await db.sql.query<{ balance: string }>(
          "select balance from wallets where id = $1",
          [wallet.id],
        )
      )[0]!.balance,
    ).toBe("90.00");
  },
);

needs("schema")(
  "down refuses while an event has not been published, and goes on once it has",
  async () => {
    const db = await database();
    await up(db);
    const event = await insertOutbox(db.sql, { aggregateId: uuid() });
    await down(db); // 0006, the index of the claim: nothing to lose
    await down(db); // 0005, the grants: nothing to lose
    const failure = down(db); // 0004: the unpublished event
    await expect(failure).rejects.toThrow(/not published/);
    await expectSqlError(failure, { code: "55000" });
    expect(await applied(db)).toEqual(["0001", "0002", "0003", "0004"]);
    await db.sql.query(
      "update outbox_messages set published_at = now() where id = $1",
      [event.id],
    );
    expect((await down(db)).reverted).toEqual(["0004_messaging"]);
  },
);
