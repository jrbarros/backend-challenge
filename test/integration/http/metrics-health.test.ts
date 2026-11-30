// Metrics, readiness and the log contract through a real instance (plan 4, task 10).
import { afterAll, expect } from "bun:test";
import { ApiError } from "../../support/api-client";
import { money, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import {
  type Suite,
  bet,
  bootSuite,
  openWallet,
} from "../../concurrency/_setup";

// One suite, with a proxy in front of Postgres: the first test reads it at boot, before any traffic; the last ones cut the database.
let booting: Promise<Suite> | undefined;
// No publisher role: the outbox tests below read the events as they were written, and a publisher (a default role since plan 6) would take them.
const suite = () =>
  (booting ??= bootSuite({
    instances: 1,
    proxies: true,
    rolesPerInstance: [["http", "consumer"]],
  }));
afterAll(async () => (await booting?.catch(() => undefined))?.stop());

const COUNTERS = [
  "wager_transactions_total",
  "idempotent_replays_total",
  "idempotency_conflicts_total",
  "retries_total",
  "dlq_messages_total",
  "wallet_lock_timeouts_total",
  "outbox_published_total",
  "reconciliation_mismatch_total",
  "idempotency_unique_retry_total",
  "reversal_unique_violation_total",
  "metrics_collect_errors_total",
];
const GAUGES = [
  "outbox_lag_seconds",
  "outbox_pending_total",
  "circuit_breaker_open",
];
type Api = Suite["apis"][number];
const counters = async (api: Api) =>
  Object.fromEntries(
    await Promise.all(
      COUNTERS.map(async (name) => [name, await api.metric(name)]),
    ),
  );
const moved = (before: Record<string, number>, after: Record<string, number>) =>
  Object.fromEntries(
    Object.keys(after)
      .filter((k) => after[k] !== before[k])
      .map((k) => [k, after[k]! - before[k]!]),
  );
const refused = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as ApiError;
const scrape = async (s: Suite) => {
  const res = await fetch(`${s.cluster.instances[0]!.baseUrl}/metrics`);
  return {
    status: res.status,
    type: res.headers.get("content-type"),
    text: await res.text(),
  };
};

needs("metrics")(
  "every metric of the contract is exposed at boot, and reads as a real zero",
  async () => {
    const { apis } = await suite();
    for (const name of [
      ...COUNTERS,
      ...GAUGES,
      "wallet_lock_wait_seconds_count",
    ])
      expect(await apis[0]!.metric(name), name).toBe(0); // the latency histogram has no series before the first request
    const { status, type, text } = await scrape(await suite());
    expect([status, type?.startsWith("text/plain")]).toEqual([200, true]);
    for (const name of [
      "wager_transactions_total",
      "dlq_messages_total",
      "wallet_lock_wait_seconds",
      "http_request_duration_seconds",
    ])
      expect(text.includes(`# TYPE ${name} `), name).toBe(true);
    await expect(
      apis[0]!.metric("a_metric_that_does_not_exist"),
    ).rejects.toThrow(/not exposed/); // a typo is an error, not a zero
  },
);

needs("metrics", "submit")(
  "one BET moves wager_transactions_total for PROCESSED and BET by one; its replay moves idempotent_replays_total by one and nothing else",
  async () => {
    const { apis } = await suite();
    const api = apis[0]!;
    const w = await openWallet(api, "100.00");
    const body = bet(w, "1.00", `m-${uuid()}`);
    const before = await counters(api);
    const processed = await api.metric("wager_transactions_total", {
      status: "PROCESSED",
      kind: "BET",
    });
    expect((await api.submit(body)).status).toBe(201);
    expect(moved(before, await counters(api))).toEqual({
      wager_transactions_total: 1,
    });
    expect(
      await api.metric("wager_transactions_total", {
        status: "PROCESSED",
        kind: "BET",
      }),
    ).toBe(processed + 1);
    const afterFirst = await counters(api);
    expect((await api.submit(body)).status).toBe(200);
    expect(moved(afterFirst, await counters(api))).toEqual({
      idempotent_replays_total: 1,
    });
  },
);

needs("metrics", "submit")(
  "a conflict moves idempotency_conflicts_total and nothing else",
  async () => {
    const { apis } = await suite();
    const api = apis[0]!;
    const w = await openWallet(api, "100.00");
    const body = bet(w, "1.00", `m-${uuid()}`);
    expect((await api.submit(body)).status).toBe(201);
    const before = await counters(api);
    const conflict = await api.submit(
      { ...body, money: money("2.00") },
      { key: `${body.providerId}:${body.externalTransactionId}` },
    );
    expect(conflict.status).toBe(409);
    expect(moved(before, await counters(api))).toEqual({
      idempotency_conflicts_total: 1,
    });
  },
);

needs("metrics", "submit")(
  "wallet_lock_wait_seconds_count grows with each financial request that takes the lock, and not with a replay, which never waits",
  async () => {
    const { apis } = await suite();
    const api = apis[0]!;
    const w = await openWallet(api, "100.00");
    const before = await api.metric("wallet_lock_wait_seconds_count");
    const bodies = [1, 2, 3].map((i) => bet(w, "1.00", `m-${uuid()}-${i}`));
    for (const b of bodies) expect((await api.submit(b)).status).toBe(201);
    expect(await api.metric("wallet_lock_wait_seconds_count")).toBe(before + 3);
    expect((await api.submit(bodies[0]!)).status).toBe(200);
    expect(await api.metric("wallet_lock_wait_seconds_count")).toBe(before + 3);
  },
);

needs("metrics", "submit")(
  "outbox_pending_total is the number of unpublished events and outbox_lag_seconds the age of the oldest, and both are zero when there is none",
  async () => {
    const { apis, sql } = await suite();
    const api = apis[0]!;
    await openWallet(api, "10.00");
    await Bun.sleep(1_100);
    const [row] = await sql.query<{ n: number }>(
      "select count(*)::int as n from outbox_messages where published_at is null and failed_at is null",
    );
    expect(row!.n).toBeGreaterThan(0); // no publisher runs here: every event of the suite is waiting
    expect(await api.metric("outbox_pending_total")).toBe(row!.n);
    expect(await api.metric("outbox_lag_seconds")).toBeGreaterThanOrEqual(1);
    await sql.query(
      "update outbox_messages set published_at = now() where published_at is null",
    ); // what a publisher does, done by hand
    expect([
      await api.metric("outbox_pending_total"),
      await api.metric("outbox_lag_seconds"),
    ]).toEqual([0, 0]);
  },
);

needs("metrics", "submit")(
  "the route label of the latency histogram is the pattern of the route, never the path that was asked",
  async () => {
    const s = await suite();
    const w = await openWallet(s.apis[0]!, "10.00");
    await s.apis[0]!.getWallet(w.id);
    await s.apis[0]!.ledger(w.id);
    await fetch(`${s.cluster.instances[0]!.baseUrl}/no/such/${uuid()}`);
    const { text } = await scrape(s);
    for (const wanted of [
      'route="/wallets/:id",method="GET",status="200"',
      'route="/wallets/:id/ledger"',
      'route="unmatched"',
    ])
      expect(text.includes(wanted), wanted).toBe(true);
    for (const unwanted of [w.id, "/no/such"])
      expect(text.includes(unwanted), "the raw path is a label").toBe(false);
  },
);

needs("metrics", "health")(
  "with Postgres cut, /metrics still answers 200 with the two database gauges absent and the error counter rising; ready says down and recovers with no restart",
  async () => {
    const s = await suite();
    const api = s.apis[0]!;
    const pid = s.cluster.instances[0]!.pid;
    s.proxies!.pg.setMode("drop");
    try {
      const cut = await scrape(s);
      expect(cut.status).toBe(200);
      expect(cut.text.includes("# TYPE outbox_pending_total gauge")).toBe(true);
      expect(/^outbox_pending_total /m.test(cut.text)).toBe(false); // no value: a scrape that could not read never says zero
      expect(/^outbox_lag_seconds /m.test(cut.text)).toBe(false);
      expect(
        await api.metric("metrics_collect_errors_total"),
      ).toBeGreaterThanOrEqual(1);
      const ready = await api.health("ready");
      expect([
        ready.status,
        ready.body.checks.postgres,
        ready.body.checks["circuit-breaker"],
      ]).toEqual([503, "down", "open"]); // the failed scrape opened the breaker
      expect(await api.metric("circuit_breaker_open")).toBe(1);
      expect((await api.health("live")).status).toBe(200);
    } finally {
      s.proxies!.pg.setMode("forward");
    }
    await pollUntil(async () => (await api.health("ready")).status === 200, {
      timeoutMs: 15_000,
      intervalMs: 200,
      description: "ready after Postgres came back",
    });
    const back = await scrape(s);
    expect(/^outbox_pending_total \d+$/m.test(back.text)).toBe(true);
    expect([
      (await api.health("ready")).body.checks["circuit-breaker"],
      await api.metric("circuit_breaker_open"),
    ]).toEqual(["closed", 0]); // its own probe closed it
    expect([
      s.cluster.instances[0]!.pid,
      s.cluster.instances[0]!.exited(),
    ]).toEqual([pid, null]); // the same process: nobody restarted it
  },
);

// What a log line may say: ids and outcomes, never what a person would not want in a log (DESIGN 6.8).
const FORBIDDEN_KEYS = [
  "amount",
  "balance",
  "money",
  "playerId",
  "payload",
  "detail",
  "initialBalance",
];
const keysOf = (value: unknown): string[] =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)])
    : [];

needs("submit")(
  "the log contract: every line is JSON, no key and no amount of a financial payload is in it, and the ids of a processed BET are",
  async () => {
    const s = await suite();
    const api = s.apis[0]!;
    const w = await openWallet(api, "9876.54");
    const first = await api.submit(bet(w, "4321.10", `l-${uuid()}`)); // PROCESSED
    const body = bet(w, "4321.20", `l-${uuid()}`);
    await api.submit(body);
    await api.submit(body); // replay
    await api.submit(
      { ...body, money: money("4747.47") },
      { key: `${body.providerId}:${body.externalTransactionId}` },
    ); // conflict
    await api.submit(bet(w, "7777.77", `l-${uuid()}`)); // rejection: not enough funds
    expect(
      (
        await refused(
          api.createWallet({
            playerId: uuid(),
            initialBalance: { amount: "8888.123", currency: "BRL" },
          }),
        )
      ).status,
    ).toBe(400); // bad payload
    await api.submit(
      wagerBody({
        wallet: { id: uuid(), playerId: uuid() },
        kind: "BET",
        amount: "5555.55",
      }),
    ); // a wallet that is not there

    const lines = s.cluster.instances[0]!.logs()
      .split("\n")
      .filter((l) => l.trim() !== "");
    expect(lines.length).toBeGreaterThan(0);
    const parsed = lines.map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(
          `a line of the log of the instance is not JSON: ${line.slice(0, 240)}`,
        );
      }
    });
    expect(
      parsed.flatMap(keysOf).filter((k) => FORBIDDEN_KEYS.includes(k)),
    ).toEqual([]);
    for (const amount of [
      "9876.54",
      "4321.10",
      "4321.20",
      "4747.47",
      "7777.77",
      "8888.123",
      "5555.55",
    ])
      expect(
        lines.filter((l) => l.includes(amount)),
        amount,
      ).toEqual([]);
    expect(
      parsed.some(
        (l) =>
          l.transactionId === first.body.transactionId && l.walletId === w.id,
      ),
    ).toBe(true);
  },
);
