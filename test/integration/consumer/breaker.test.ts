// The breaker against a real Postgres reached through the TCP proxy of plan 1 (plan 5, task 2): the failures it must open on (a dropped
// server, a frozen one), the ones it must not (a rule of the schema, a lock that did not come), and that it closes by itself when the
// server comes back, with nothing restarted.
import { afterAll, expect } from "bun:test";
import { CircuitBreaker } from "../../../src/database/circuit-breaker";
import { Database } from "../../../src/database/database";
import { DbError } from "../../../src/database/db-error";
import { appUrl } from "../../support/app-role";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { holdRowLock } from "../../support/sql";
import { startTcpProxy, type TcpProxy } from "../../support/tcp-proxy";
import { uuid } from "../../support/builders";
import { insertWallet } from "../schema/_rows";
import { useSchemaDb } from "../schema/_db";

const schema = useSchemaDb();
let proxy: TcpProxy | undefined;
const opened: { db: Database; breaker: CircuitBreaker }[] = [];
afterAll(async () => {
  for (const { db, breaker } of opened) {
    breaker.dispose();
    await db.close().catch(() => undefined);
  }
  await proxy?.close();
});

async function setup() {
  const s = await schema();
  const target = new URL(s.url);
  proxy ??= await startTcpProxy({
    host: target.hostname,
    port: Number(target.port),
  });
  proxy.setMode("forward");
  const through = new URL(appUrl(s.url));
  through.port = String(proxy.port);
  const changes: boolean[] = [];
  const probes = { count: 0 };
  let breaker!: CircuitBreaker;
  const db = await Database.create({
    databaseUrl: through.toString(),
    poolMax: 3,
    acquireTimeoutMs: 1_000,
    lockTimeoutMs: 300,
    statementTimeoutMs: 2_000,
    idleInTransactionTimeoutMs: 5_000,
    queryTimeoutMs: 500,
    connectTimeoutMs: 500,
    onInfraFailure: () => breaker.reportInfraFailure(),
  });
  breaker = new CircuitBreaker({
    minCooldownMs: 50,
    maxCooldownMs: 200,
    probe: () => (probes.count++, db.ping(1_500)),
    onChange: (open) => changes.push(open),
  });
  opened.push({ db, breaker });
  await db.read("select 1"); // one pooled connection, established while the proxy forwards
  return {
    db,
    breaker,
    changes,
    probes,
    owner: s.owner,
    url: s.url,
    proxy: proxy!,
  };
}
const failure = async (p: Promise<unknown>) =>
  (await p.then(
    () => undefined,
    (e: unknown) => e,
  )) as DbError;

needs("schema")(
  "a dropped server opens it on the first failed call, its probe keeps failing, and it closes by itself once the server is back",
  async () => {
    const { db, breaker, changes, probes, proxy } = await setup();
    proxy.setMode("drop");
    const error = await failure(db.read("select 1"));
    expect([error.kind, breaker.state]).toEqual(["TRANSIENT_INFRA", "open"]);
    await pollUntil(() => probes.count >= 3, {
      timeoutMs: 5_000,
      intervalMs: 20,
      description: "three probes against the dropped server",
    });
    expect(breaker.state).not.toBe("closed");
    proxy.setMode("forward");
    await pollUntil(() => breaker.state === "closed", {
      timeoutMs: 5_000,
      intervalMs: 20,
      description: "the breaker to close",
    });
    expect(changes).toEqual([true, false]);
    expect((await db.read<{ n: number }>("select 1 as n"))[0]!.n).toBe(1); // the same Database, the same pool: nothing was restarted
  },
);

needs("schema")(
  "a frozen server opens it through the query timeout of the client, never through a connection error, and a probe against it fails within its own 1500 ms",
  async () => {
    const { db, breaker, proxy } = await setup();
    proxy.setMode("blackhole");
    const started = performance.now();
    const error = await failure(db.read("select 1")); // the idle connection of the pool is used: the query goes out and is never answered
    const took = performance.now() - started;
    expect([error.kind, breaker.state]).toEqual(["TRANSIENT_INFRA", "open"]);
    expect(error.message).toMatch(/query read timeout/i);
    expect(took).toBeGreaterThanOrEqual(400); // it waited for the timeout of the client (500 ms): it was not a refused connection
    const probeStarted = performance.now();
    await expect(db.ping(1_500)).rejects.toThrow();
    const probeTook = performance.now() - probeStarted;
    expect(probeTook).toBeGreaterThanOrEqual(1_400);
    expect(probeTook).toBeLessThan(2_500);
    proxy.setMode("forward");
    await pollUntil(() => breaker.state === "closed", {
      timeoutMs: 8_000,
      intervalMs: 50,
      description: "the breaker to close after the freeze",
    });
  },
);

needs("schema")(
  "a rule of the schema (23514) and a lock that did not come (55P03) are the caller's business: they never open it",
  async () => {
    const { db, breaker, url } = await setup();
    const check = await failure(
      db.transaction((tx) =>
        tx.execute(
          `insert into wallets (id, player_id, currency, balance, version) values (?, ?, 'BRL', -1, 1)`,
          [uuid(), uuid()],
        ),
      ),
    );
    expect([check.kind, check.sqlstate, breaker.state]).toEqual([
      "INVARIANT",
      "23514",
      "closed",
    ]);
    const w = await insertWallet((await schema()).owner);
    const hold = await holdRowLock(url, "wallets", w.id);
    try {
      const lock = await failure(
        db.transaction((tx) =>
          tx.query("select id from wallets where id = ? for no key update", [
            w.id,
          ]),
        ),
      );
      expect([lock.kind, lock.sqlstate, breaker.state]).toEqual([
        "LOCK_TIMEOUT",
        "55P03",
        "closed",
      ]);
    } finally {
      await hold.release();
    }
  },
);
