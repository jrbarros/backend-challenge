// The layer the money path stands on (plan 4, task 2): transactions that bind real parameters, carry their own timeouts, run again on a
// deadlock in a new transaction, and tell a lock timeout, an invariant and a lost connection apart.
import { afterAll, expect } from "bun:test";
import { Database, type DatabaseOptions } from "../../../src/database/database";
import { DbError } from "../../../src/database/db-error";
import { WalletSchema, type WalletRow } from "../../../src/database/entities";
import { appUrl } from "../../support/app-role";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { holdRowLock } from "../../support/sql";
import { startTcpProxy } from "../../support/tcp-proxy";
import { TEST_PG_PORT } from "../../support/compose-wait";
import { useAppDb } from "../../support/app-db";
import { insertWallet } from "../schema/_rows";

const app = useAppDb();
const extra: Database[] = [];
afterAll(() => Promise.all(extra.map((d) => d.close().catch(() => undefined))));
const more = async (url: string, o: Partial<DatabaseOptions> = {}) => {
  const db = await Database.create({
    databaseUrl: url,
    poolMax: 2,
    acquireTimeoutMs: 1_000,
    lockTimeoutMs: 1_500,
    statementTimeoutMs: 2_500,
    idleInTransactionTimeoutMs: 4_500,
    ...o,
  });
  extra.push(db);
  return db;
};
const dbError = async (promise: Promise<unknown>): Promise<DbError> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  return error as DbError;
};
const deadlock = () =>
  Object.assign(new Error("deadlock detected"), { code: "40P01" });

needs("schema")(
  "a transaction commits what it wrote, and an exception rolls all of it back",
  async () => {
    const { db, owner } = await app();
    const kept = uuid();
    const lost = uuid();
    const insert = (
      tx: { execute(sql: string, p?: unknown[]): Promise<number> },
      id: string,
    ) =>
      tx.execute(
        `insert into wallets (id, player_id, currency, balance, version) values (?, ?, 'BRL', '0.00', 1)`,
        [id, uuid()],
      );
    expect(await db.transaction((tx) => insert(tx, kept))).toBe(1);
    await expect(
      db.transaction(async (tx) => {
        await insert(tx, lost);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom"); // the error of the caller is the caller's, not a DbError
    expect(
      await owner.query("select id from wallets where id = any($1::uuid[])", [
        [kept, lost],
      ]),
    ).toEqual([{ id: kept }]);
  },
);

needs("schema")(
  "? placeholders bind real parameters: hostile text is stored as text, numeric comes back as a string, and a value never becomes SQL",
  async () => {
    const { db, owner } = await app();
    const hostile = "x'; drop table wallets; --";
    const id = uuid();
    await db.transaction((tx) =>
      tx.execute(
        `insert into outbox_messages (id, aggregate_id, event_type, payload) values (?, ?, ?, ?::jsonb)`,
        [id, uuid(), hostile, JSON.stringify({ a: [1, "two"] })],
      ),
    );
    const [row] = await db.read<{
      event_type: string;
      payload: { a: unknown[] };
    }>("select event_type, payload from outbox_messages where id = ?", [id]);
    expect(row).toEqual({ event_type: hostile, payload: { a: [1, "two"] } });
    expect(
      await owner.query(`select to_regclass('wallets')::text as t`),
    ).toEqual([{ t: "wallets" }]);
    expect(
      await db.read("select ?::numeric as n, ?::bigint as b", [
        "12.30",
        "9007199254740993",
      ]),
    ).toEqual([{ n: "12.30", b: "9007199254740993" }]);
  },
);

needs("schema")(
  "how an array binds: as one value cast to an array, not expanded into a list (plan 6 relies on this)",
  async () => {
    const { db } = await app();
    const ids = [uuid(), uuid(), uuid()];
    expect(
      await db.read<{ n: number }>("select cardinality(?::uuid[])::int as n", [
        `{${ids.join(",")}}`,
      ]),
    ).toEqual([{ n: 3 }]); // the literal text of an array
    await db.transaction(async (tx) =>
      expect(
        await tx.query<{ n: number }>(
          "select cardinality(?::uuid[])::int as n",
          [`{${ids.join(",")}}`],
        ),
      ).toEqual([{ n: 3 }]),
    );
  },
);

needs("schema")(
  "the first statement of a transaction sets the three timeouts for it alone",
  async () => {
    const { url } = await app();
    const db = await more(appUrl(url), { poolMax: 1 }); // one connection, so the next transaction reuses it
    const show = `select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as statement, current_setting('idle_in_transaction_session_timeout') as idle`;
    expect(await db.transaction((tx) => tx.query(show))).toEqual([
      { lock: "1500ms", statement: "2500ms", idle: "4500ms" },
    ]);
    expect(await db.read(show)).toEqual([
      { lock: "0", statement: "0", idle: "0" },
    ]); // gone with the transaction: nothing leaks to the next use of the connection
  },
);

needs("schema")(
  "a lock timeout is a DbError of kind LOCK_TIMEOUT, SQLSTATE 55P03, and the function ran once",
  async () => {
    const { url, owner } = await app();
    const w = await insertWallet(owner);
    const db = await more(appUrl(url), { lockTimeoutMs: 300 });
    const held = await holdRowLock(url, "wallets", w.id);
    try {
      let runs = 0;
      const started = performance.now();
      const error = await dbError(
        db.transaction(async (tx) => {
          runs++;
          await tx.query(
            "select id from wallets where id = ? for no key update",
            [w.id],
          );
        }),
      );
      expect([error.kind, error.sqlstate, runs]).toEqual([
        "LOCK_TIMEOUT",
        "55P03",
        1,
      ]);
      expect(performance.now() - started).toBeLessThan(1_500); // the 300 ms of the lock, not the 5 s of a statement
    } finally {
      await held.release();
    }
  },
);

needs("schema")(
  "a deadlock is run again in a new transaction, up to three times in all",
  async () => {
    const { db } = await app();
    const txids: string[] = [];
    let runs = 0;
    const result = await db.transaction(async (tx) => {
      runs++;
      txids.push(
        (await tx.query<{ t: string }>("select txid_current()::text as t"))[0]!
          .t,
      );
      if (runs === 1) throw deadlock();
      return "done";
    });
    expect([result, runs, new Set(txids).size]).toEqual(["done", 2, 2]); // two runs, two different transactions
    let always = 0;
    const error = await dbError(
      db.transaction(async () => {
        always++;
        throw deadlock();
      }),
    );
    expect([error.kind, error.sqlstate, always]).toEqual([
      "RETRY_TRANSACTION",
      "40P01",
      3,
    ]);
  },
);

needs("schema")(
  "a violated rule of the schema is an INVARIANT with the name of the constraint",
  async () => {
    const { db } = await app();
    const error = await dbError(
      db.transaction((tx) =>
        tx.execute(
          `insert into wallets (id, player_id, currency, balance, version) values (?, ?, 'BRL', '-1.00', 1)`,
          [uuid(), uuid()],
        ),
      ),
    );
    expect([error.kind, error.sqlstate, error.constraint]).toEqual([
      "INVARIANT",
      "23514",
      "ck_wallet_balance",
    ]);
  },
);

needs("schema")(
  "a server that refuses the connection is TRANSIENT_INFRA, and creating the Database does not need the server",
  async () => {
    const db = await more("postgres://wagering_app:x@127.0.0.1:1/nothing"); // does not throw: it connects when it is used
    const error = await dbError(db.read("select 1"));
    expect(error.kind).toBe("TRANSIENT_INFRA");
    expect(
      (await dbError(db.transaction((tx) => tx.query("select 1")))).kind,
    ).toBe("TRANSIENT_INFRA");
    await expect(db.ping(500)).rejects.toThrow();
  },
);

needs("schema")(
  "a frozen server fails a query and a new connection in bounded time, as TRANSIENT_INFRA, and the pool serves again afterwards",
  async () => {
    const { url } = await app();
    const proxy = await startTcpProxy({
      host: "127.0.0.1",
      port: TEST_PG_PORT,
    });
    try {
      const through = new URL(appUrl(url));
      through.port = String(proxy.port);
      const db = await more(through.toString(), {
        queryTimeoutMs: 700,
        connectTimeoutMs: 700,
        statementTimeoutMs: 30_000,
      });
      expect(await db.read("select 1 as one")).toEqual([{ one: 1 }]); // through the proxy, working
      proxy.setMode("blackhole");
      for (const attempt of [
        () => db.read("select 1"),
        () => db.transaction((tx) => tx.query("select 1")),
      ]) {
        const started = performance.now();
        const error = await dbError(attempt());
        expect(error.kind).toBe("TRANSIENT_INFRA");
        expect(performance.now() - started).toBeLessThan(3_000); // the client-side bounds, not the 30 s of the statement timeout
      }
      const started = performance.now();
      await expect(db.ping(500)).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(1_500);
      proxy.setMode("forward");
      expect(await db.read("select 2 as two")).toEqual([{ two: 2 }]);
    } finally {
      await proxy.close();
    }
  },
);

needs("schema")(
  "the six entity schemas load and the read side returns numeric as a string",
  async () => {
    const { db, owner } = await app();
    const w = await insertWallet(owner, { balance: "0.00" });
    const rows = await db.em().find<WalletRow>(WalletSchema, { id: w.id });
    expect(rows).toHaveLength(1);
    expect([rows[0]!.balance, rows[0]!.version, rows[0]!.currency]).toEqual([
      "0.00",
      1,
      "BRL",
    ]);
    expect(db.entityNames().sort()).toEqual([
      "InboxMessageRow",
      "LedgerEntryRow",
      "MessageFailureRow",
      "OutboxMessageRow",
      "WagerTransactionRow",
      "WalletRow",
    ]);
  },
);

needs("schema")(
  "onQuery sees every statement, the ones of a transaction included",
  async () => {
    const { db, queries } = await app();
    const marker = `select '${uuid()}' as marker`;
    await db.transaction((tx) => tx.query(marker));
    await db.read(marker);
    expect(queries.filter((q) => q === marker)).toHaveLength(2);
  },
);

needs("schema")(
  "global admission bounds queued reads and ORM reads before the pool, preserves the owner and does not report an outage",
  async () => {
    const { url } = await app();
    let infrastructureFailures = 0;
    const db = await more(url, {
      poolMax: 1,
      admission: { maxQueue: 1, maxWaitMs: 30 },
      onInfraFailure: () => infrastructureFailures++,
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const owner = db.transaction(async (tx) => {
      await tx.query("select 1");
      entered();
      await held;
      return "committed";
    });
    await ready;
    try {
      let ormRan = false;
      const waiting = db.read("select 2").catch((e) => e);
      const overflow = await db
        .reading(async () => {
          ormRan = true;
          return 3;
        })
        .catch((e) => e);
      expect([overflow.code, ormRan]).toEqual(["SERVICE_BUSY", false]);
      expect((await waiting).code).toBe("SERVICE_BUSY");
      expect(infrastructureFailures).toBe(0);
    } finally {
      release();
    }
    expect(await owner).toBe("committed");
    expect(await db.read("select 42::int as n")).toEqual([{ n: 42 }]);
  },
);
