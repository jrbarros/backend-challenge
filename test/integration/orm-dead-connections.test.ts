// Experiments E5 and E6 of the design (DESIGN 6.2 and 6.9): the ORM we picked must give its pool back when backends die in the middle of a
// transaction, must survive a dead idle client, and must run the money path's SQL on the transaction's own connection with real parameters.
// A pool that keeps a client after its connection died is the failure that matters most in this layer: here the backends are killed in the
// ways below and the pool has to stay usable.
import type { Knex } from "@mikro-orm/postgresql";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createOrm } from "../../src/database/orm";
import { TEST_ADMIN_URL, waitForPg } from "../support/compose-wait";
import { pollUntil } from "../support/poll";
import { connectSql } from "../support/sql";
import {
  createSuiteDatabase,
  type SuiteDatabase,
  sqlFilesRunner,
} from "../support/suite-database";

const FIXTURES = `${import.meta.dir}/../support/fixtures/migrations`;
const APP_NAME = "orm-dead-connections";

// The killer and the observer talk to the server through the admin database: terminating the backends of the test database by name would
// also kill the test's own pooled connections, and a pg Pool without an error listener dies on that.
const admin = connectSql(TEST_ADMIN_URL);
let db: SuiteDatabase;
beforeAll(async () => {
  await waitForPg();
  db = await createSuiteDatabase({
    adminUrl: TEST_ADMIN_URL,
    migrationsDir: FIXTURES,
    runMigrations: sqlFilesRunner(FIXTURES),
  });
});
afterAll(async () => {
  await db?.drop();
  await admin.close();
});

const backends = (state: string, query = "%") =>
  admin.query<{ n: number }>(
    `select count(*)::int as n from pg_stat_activity where datname = $1 and application_name = $2 and state = $3 and query like $4`,
    [db.name, APP_NAME, state, query],
  );
const terminate = (state?: string) =>
  admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and application_name = $2 and ($3::text is null or state = $3)`,
    [db.name, APP_NAME, state ?? null],
  );

test("six backends killed in the middle of a transaction leave the pool usable", async () => {
  const orm = await createOrm({
    databaseUrl: db.url,
    poolMax: 2,
    applicationName: APP_NAME,
  });
  try {
    for (let i = 0; i < 6; i++) {
      const outcome = orm.em
        .fork()
        .transactional((em) =>
          (em.getTransactionContext() as Knex.Transaction).raw(
            "select pg_sleep(5)",
          ),
        )
        .then(
          () => ({ code: "completed" }),
          (error: { code?: string }) => ({ code: error.code }),
        );
      await pollUntil(
        async () => (await backends("active", "%pg_sleep%"))[0]!.n >= 1,
        {
          timeoutMs: 5_000,
          intervalMs: 20,
          description: `transaction ${i} to be sleeping inside the server`,
        },
      );
      await terminate();
      expect(await outcome).toEqual({ code: "57P01" }); // admin_shutdown: the backend was terminated, and the caller was told so
    }
    const started = performance.now();
    const rows = (await orm.em.getKnex().raw("select 1 as one")).rows;
    expect(rows).toEqual([{ one: 1 }]);
    expect(performance.now() - started).toBeLessThan(3_000); // six deaths against a pool of two, and it serves at once
  } finally {
    await orm.close();
  }
}, 60_000);

test("an idle client that dies does not take the process down and the next query works", async () => {
  const orm = await createOrm({
    databaseUrl: db.url,
    poolMax: 2,
    applicationName: APP_NAME,
  });
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => void uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);
  try {
    await orm.em.getKnex().raw("select 1"); // the pool now holds an idle client
    await pollUntil(async () => (await backends("idle"))[0]!.n >= 1, {
      timeoutMs: 5_000,
      intervalMs: 20,
      description: "an idle backend of the app",
    });
    await terminate("idle");
    await Bun.sleep(300); // the one sleep: the event under test is the absence of a crash, there is nothing to poll for
    expect(uncaught).toEqual([]);
    expect((await orm.em.getKnex().raw("select 2 as two")).rows).toEqual([
      { two: 2 },
    ]);
  } finally {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
    await orm.close();
  }
}, 30_000);

test("trx.raw binds parameters inside the transaction and the other ways do not", async () => {
  const orm = await createOrm({
    databaseUrl: db.url,
    poolMax: 2,
    applicationName: APP_NAME,
  });
  try {
    await orm.em.fork().transactional(async (em) => {
      const trx = em.getTransactionContext() as Knex.Transaction;
      const txid = async () =>
        (await trx.raw("select txid_current()::text as tx")).rows[0]
          .tx as string;
      const first = await txid();
      expect(await txid()).toBe(first); // one transaction

      // The trap of the design: the connection of the entity manager is not the transaction's. If an ORM upgrade makes these equal, the
      // contract note of plan 2 (and plan 4) is out of date: update it, not this assertion alone.
      const other = (
        (await em
          .getConnection()
          .execute("select txid_current()::text as tx")) as { tx: string }[]
      )[0]!.tx;
      expect(other).not.toBe(first);

      const hostile = "it's; drop table probe; --";
      expect((await trx.raw("select ?::text as a", [hostile])).rows[0].a).toBe(
        hostile,
      ); // a bound value, never part of the SQL text
      expect(
        (await trx.raw("select ?::numeric as n", ["12.30"])).rows[0].n,
      ).toBe("12.30"); // numeric stays a string, exact
    });
    expect(
      (
        await db.sql.query<{ found: string | null }>(
          `select to_regclass('probe')::text as found`,
        )
      )[0]!.found,
    ).toBe("probe"); // still there
  } finally {
    await orm.close();
  }
}, 30_000);
