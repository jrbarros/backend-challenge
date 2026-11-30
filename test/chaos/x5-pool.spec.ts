// X-5: the connection pool (TEST-DESIGN section 7): killed backends give their slots back, an exhausted pool is a 503 and never a hang,
// and a dead idle client does not take the process down (the idle-client error).
import { expect } from "bun:test";
import { money, range, uuid } from "../support/builders";
import { needs } from "../support/caps";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import { holdRowLock, type SqlClient } from "../support/sql";
import { pollForAllEvents } from "../support/sqs-harness";
import { bet, openWallet } from "../concurrency/_setup";
import { APP_NAME, useChaosSuite } from "./_chaos";

const suite = useChaosSuite({ instances: 1, env: { DB_POOL_MAX: "2" } });

// pg_terminate_backend on the app's backends, and only on those: they say their name (PGAPPNAME)
const killAppBackends = async (
  sql: SqlClient,
  databaseName: string,
  only: "all" | "idle" = "all",
) =>
  (
    await sql.query<{ killed: boolean }>(
      `select pg_terminate_backend(pid) as killed from pg_stat_activity where datname = $1 and application_name = $2 and ($3 = 'all' or state = 'idle')`,
      [databaseName, APP_NAME, only],
    )
  ).length;

needs("pool")(
  "X-5 killed backends do not leak pool slots",
  async () => {
    const { apis, sql, db, cluster } = await suite();
    const run = uuid();
    const w = await openWallet(apis[0]!, "100.00");
    let killed = 0;
    for (const round of range(3)) {
      const held = await holdRowLock(db.url, "wallets", w.id); // the app's transactions begin and wait for this row: they are mid-transaction
      const inFlight = [
        apis[0]!.submit(bet(w, "1.00", `x5-${run}-${round}-a`)),
        apis[0]!.submit(bet(w, "1.00", `x5-${run}-${round}-b`)),
      ];
      await Bun.sleep(500);
      killed += await killAppBackends(sql, db.name);
      await held.release();
      for (const r of await Promise.all(inFlight))
        expect([201, 503]).toContain(r.status); // an answer, never a 500 and never a hang

      // the pool of 2 serves again within 3 s: the slots of the dead backends were given back
      await pollUntil(
        async () =>
          (await apis[0]!.submit(bet(w, "1.00", `x5-${run}-${round}-ok`)))
            .status === 201,
        {
          timeoutMs: 3_000,
          intervalMs: 100,
          description: "the pool to serve again",
        },
      );
    }
    expect(killed).toBeGreaterThanOrEqual(6); // six backends killed in the middle of a transaction, two at a time
    expect(cluster.instances[0]!.exited()).toBeNull();
    await assertWalletConsistent(sql, w.id);
  },
  120_000,
);

// A request with no slot must give up before the two that hold the slots do, or it would simply be served late: the wait for a connection is
// half a second here, and the holders wait two seconds for their rows.
const exhausted = useChaosSuite({
  instances: 1,
  env: { DB_POOL_MAX: "2", DB_ACQUIRE_TIMEOUT_MS: "500" },
});

needs("pool", "submit")(
  "X-5 an exhausted pool is a 503 and never a hang",
  async () => {
    const { apis, sql, db } = await exhausted();
    const api = apis[0]!;
    const run = uuid();
    const [a1, a2, b] = [
      await openWallet(api, "100.00"),
      await openWallet(api, "100.00"),
      await openWallet(api, "100.00"),
    ];
    // One held wallet cannot take the pool: the admission lets one transaction of a wallet run at a time, and the others wait in memory with no
    // connection (C-3 shows another wallet served meanwhile). Two held wallets can: one transaction each, both waiting for a row, and no slot left.
    const held = [
      await holdRowLock(db.url, "wallets", a1.id),
      await holdRowLock(db.url, "wallets", a2.id),
    ];
    const started = performance.now();
    const timed = async (body: ReturnType<typeof bet>) => {
      const res = await api.submit(body);
      return {
        status: res.status,
        code: res.body.errorCode as string,
        retryAfter: res.headers.get("retry-after"),
        ms: performance.now() - started,
      };
    };
    try {
      const holders = [a1, a2].flatMap((w, i) =>
        range(2).map((k) => timed(bet(w, "1.00", `x5-${run}-a${i}-${k}`))),
      ); // the second of each wallet waits its turn in memory
      await Bun.sleep(500);
      const onB = await timed(bet(b, "1.00", `x5-${run}-b`)); // no slot left for it
      expect([onB.status, onB.code, onB.retryAfter]).toEqual([
        503,
        "SERVICE_BUSY",
        "1",
      ]);
      expect(onB.ms).toBeLessThan(1_900); // refused by the pool: the two that hold the slots are still waiting for their rows
      for (const answer of await Promise.all(holders)) {
        expect(answer.status).toBe(503); // every one of them an answer, and none of them a 500
        expect(answer.ms).toBeLessThan(15_000);
      }
    } finally {
      for (const hold of held) await hold.release();
    }
    await pollUntil(
      async () =>
        (await api.submit(bet(b, "1.00", `x5-${run}-after`))).status === 201,
      {
        timeoutMs: 10_000,
        intervalMs: 200,
        description: "the app to serve again",
      },
    );
    expect((await api.getWallet(b.id)).balance).toEqual(money("99.00"));
    for (const w of [a1, a2, b]) await assertWalletConsistent(sql, w.id);
  },
  120_000,
);

needs("pool")(
  "X-5 a dead idle client does not take the process down",
  async () => {
    const { apis, sql, db, cluster } = await suite();
    const run = uuid();
    const w = await openWallet(apis[0]!, "100.00");
    for (const i of range(4))
      expect(
        (await apis[0]!.submit(bet(w, "1.00", `x5-${run}-warm${i}`))).status,
      ).toBe(201); // the pool now holds idle clients
    expect(await killAppBackends(sql, db.name, "idle")).toBeGreaterThan(0);
    await Bun.sleep(1_000);
    expect(cluster.instances[0]!.exited()).toBeNull();
    expect((await apis[0]!.health("live")).status).toBe(200);
    await pollUntil(
      async () =>
        (await apis[0]!.submit(bet(w, "1.00", `x5-${run}-after`))).status ===
        201,
      {
        timeoutMs: 3_000,
        intervalMs: 100,
        description: "the pool to serve again",
      },
    );
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

// Found by tracing the publisher under the load run. It took a connection of the instance's pool for every statement (a claim, then a mark for
// each call to the queue) and waited each time behind the requests: half of each of its cycles, and an outbox that fell behind for as long as
// the instance was busy. It has connections of its own: requests that hold every connection of the pool do not hold the events.
// the two requests hold their connections for six seconds unless their rows are released: longer than the event is given to arrive
const heldByRequests = useChaosSuite({
  instances: 1,
  env: {
    DB_POOL_MAX: "2",
    LOCK_TIMEOUT_MS: "6000",
    STATEMENT_TIMEOUT_MS: "8000",
  },
});

needs("pool", "outbox")(
  "X-5 the publisher does not wait for the pool of the requests: with every connection held by requests, an event is still published",
  async () => {
    const { apis, sql, db, queues } = await heldByRequests();
    const api = apis[0]!;
    const run = uuid();
    const [a1, a2] = [
      await openWallet(api, "100.00"),
      await openWallet(api, "100.00"),
    ];
    const locks = [
      await holdRowLock(db.url, "wallets", a1.id),
      await holdRowLock(db.url, "wallets", a2.id),
    ];
    let settled = 0;
    const holders = [a1, a2].map((w, i) =>
      api.submit(bet(w, "1.00", `x5-${run}-hold${i}`)).finally(() => settled++),
    );
    try {
      // both connections of the pool are now in a transaction that waits for its row
      await pollUntil(
        async () =>
          (
            await sql.query(
              `select 1 from pg_stat_activity where datname = $1 and application_name = $2 and wait_event_type = 'Lock'`,
              [db.name, APP_NAME],
            )
          ).length === 2,
        {
          timeoutMs: 3_000,
          intervalMs: 50,
          description: "the two requests to hold the two connections",
        },
      );
      const id = uuid();
      await sql.query(
        `insert into outbox_messages (id, aggregate_id, event_type, payload) values ($1, $2, 'WalletBalanceChanged', $3::jsonb)`,
        [id, uuid(), JSON.stringify({ eventId: id })],
      );
      const received = await pollForAllEvents(queues.events, [id], {
        timeoutMs: 3_000,
      });
      expect(received.some((e) => e.eventId === id)).toBe(true);
      expect(settled).toBe(0); // the requests still hold both connections: the event did not wait for them
    } finally {
      for (const lock of locks) await lock.release();
    }
    for (const answer of await Promise.all(holders))
      expect(answer.status).toBe(201);
    for (const w of [a1, a2]) await assertWalletConsistent(sql, w.id);
  },
  60_000,
);
