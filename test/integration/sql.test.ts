import { expect, test } from "bun:test";
import { pollUntil } from "../support/poll";
import { TEST_ADMIN_URL, waitForPg } from "../support/compose-wait";
import {
  assertConnectedToTestDatabase,
  EnvGuardError,
} from "../support/env-guard";
import { connectSql, holdRowLock } from "../support/sql";
import { createSuiteDatabase, sqlFilesRunner } from "../support/suite-database";

test("connectSql runs parameterised queries and returns the rows", async () => {
  await waitForPg();
  const sql = connectSql(TEST_ADMIN_URL);
  try {
    expect(
      await sql.query<{ n: number }>("select $1::int + 1 as n", [41]),
    ).toEqual([{ n: 42 }]);
  } finally {
    await sql.close();
  }
});

test("close() ends the pool", async () => {
  await waitForPg();
  const sql = connectSql(TEST_ADMIN_URL);
  await sql.query("select 1");
  await sql.close();
  await expect(sql.query("select 1")).rejects.toThrow();
});

test("assertConnectedToTestDatabase compares against the real current_database()", async () => {
  await waitForPg();
  const sql = connectSql(TEST_ADMIN_URL);
  try {
    await assertConnectedToTestDatabase(sql, "postgres");
    await expect(
      assertConnectedToTestDatabase(sql, "wagering_test_x"),
    ).rejects.toThrow(EnvGuardError);
  } finally {
    await sql.close();
  }
});

const FIXTURES = `${import.meta.dir}/../support/fixtures/migrations`;

type Db = Awaited<ReturnType<typeof createSuiteDatabase>>;
const lockSessions = (db: Db) =>
  db.sql.query(
    "select 1 from pg_stat_activity where application_name = 'holdRowLock' and datname = current_database()",
  );
const noLockSessions = (db: Db) =>
  pollUntil(async () => (await lockSessions(db)).length === 0, {
    timeoutMs: 2_000,
    description: "the holdRowLock connection is closed",
  });

// A suite database with one probe row, and a lock probe that fails at once (55P03) instead of waiting.
async function withProbeRow(
  run: (
    db: Db,
    id: string,
    tryLock: (mode: string) => Promise<unknown[]>,
  ) => Promise<void>,
) {
  await waitForPg();
  const db = await createSuiteDatabase({
    adminUrl: TEST_ADMIN_URL,
    migrationsDir: FIXTURES,
    runMigrations: sqlFilesRunner(FIXTURES),
  });
  try {
    const [{ id }] = await db.sql.query<{ id: string }>(
      "insert into probe(v) values ('x') returning id",
    );
    await run(db, id, (mode) =>
      db.sql.query(`select 1 from probe where id = $1 for ${mode} nowait`, [
        id,
      ]),
    );
  } finally {
    await db.drop();
  }
}

test("holdRowLock keeps the row locked until released", () =>
  withProbeRow(async (db, id, tryLock) => {
    const lock = await holdRowLock(db.url, "probe", id);
    expect(await lockSessions(db)).toHaveLength(1);
    await expect(tryLock("update")).rejects.toMatchObject({ code: "55P03" });
    await expect(tryLock("no key update")).rejects.toMatchObject({
      code: "55P03",
    });
    expect(await tryLock("key share")).toHaveLength(1); // what a foreign key insert takes: this is NO KEY UPDATE, not UPDATE
    await lock.release();
    expect(await tryLock("update")).toHaveLength(1);
    await noLockSessions(db); // release also closes the connection
  }));

test("holdRowLock release can be called twice", () =>
  withProbeRow(async (db, id) => {
    const lock = await holdRowLock(db.url, "probe", id);
    await lock.release();
    await lock.release();
  }));

test("holdRowLock refuses a row that does not exist and leaves no connection behind", () =>
  withProbeRow(async (db) => {
    await expect(
      holdRowLock(db.url, "probe", crypto.randomUUID()),
    ).rejects.toThrow(/no row/);
    await noLockSessions(db);
  }));

test("holdRowLock refuses a table name that is not a plain identifier", () =>
  withProbeRow(async (db, id) => {
    await expect(
      holdRowLock(db.url, "probe; drop table probe", id),
    ).rejects.toThrow(/plain table name/);
    expect(await db.sql.query("select 1 from probe")).toHaveLength(1);
  }));

test("a held lock whose database is dropped under it does not crash the run, and release reports it", () =>
  withProbeRow(async (db, id) => {
    const lock = await holdRowLock(db.url, "probe", id);
    await db.drop(); // WITH (FORCE) kills the lock connection
    await expect(lock.release()).rejects.toThrow();
  }));
