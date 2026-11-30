import { afterEach, expect, test } from "bun:test";
import {
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { connect } from "node:net";
import { ApiClient } from "../../../support/api-client";
import { wagerBody } from "../../../support/builders";
import { needs } from "../../../support/caps";
import { TEST_SQS_PORT, waitForInfra } from "../../../support/compose-wait";
import {
  insertWallet,
  openFixtureDatabase,
} from "../../../support/fixtures/ledger-seed";
import {
  createQueues,
  queueDepth,
  type QueueSet,
} from "../../../support/sqs-harness";
import type { SqlClient } from "../../../support/sql";
import { startTcpProxy } from "../../../support/tcp-proxy";
import { openWallet, useSuite } from "../../../concurrency/_setup";
import {
  newContext,
  runPhase,
  type PhaseResult,
  type Scenario,
} from "../phases";
import { PhaseRecorder } from "../recorder";
import { MetricsScraper } from "../scrape";
import { runOutboxLag } from "./outbox-lag";
import { runPgPause } from "./pg-pause";
import { runSqsOutage } from "./sqs-outage";
import { runSqsPath } from "./sqs-path";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// A "database" that echoes, behind a proxy: what a model of the app or of the publisher reaches, or does not, as the proxy is switched.
async function proxied() {
  const echo = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: (socket, data) => void socket.write(data) },
  });
  const proxy = await startTcpProxy({ host: "127.0.0.1", port: echo.port });
  closers.push(async () => {
    await proxy.close();
    echo.stop(true);
  });
  return proxy;
}
type Reach = "ok" | "timeout" | "refused";
const reach = (port: number, timeoutMs = 50) =>
  new Promise<Reach>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (result: Reach) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done("timeout"), timeoutMs);
    socket.once("connect", () => socket.write("ping"));
    socket.once("data", () => done("ok"));
    socket.once("error", () => done("refused"));
  });

const phaseOf = (ms: number) => async (): Promise<PhaseResult> => {
  await Bun.sleep(ms);
  return {
    name: "http",
    mode: "open",
    durationMs: ms,
    ...new PhaseRecorder().summary(ms),
  };
};

test("sqs outage: the proxy is dropped for cutMs and restored, recoveryMs is measured from the restore", async () => {
  const proxy = await proxied();
  // The outbox of a model: an event arrives on every tick, and five are published on a tick when the queue can be reached through the proxy.
  let pending = 0;
  const ticks: { at: number; reach: Reach }[] = [];
  const timer = setInterval(async () => {
    const result = await reach(proxy.port, 30);
    ticks.push({ at: performance.now(), reach: result });
    pending = result === "ok" ? Math.max(0, pending + 1 - 5) : pending + 1;
  }, 10);
  closers.push(() => clearInterval(timer));

  const started = performance.now();
  const result = await runSqsOutage({
    sqsProxy: proxy,
    cutMs: 500,
    cutAfterMs: 150,
    phase: phaseOf(1_000),
    backlog: async () => pending,
    pollMs: 10,
    recoveryTimeoutMs: 3_000,
  });

  const down = ticks.filter((t) => t.reach !== "ok");
  expect(down.every((t) => t.reach === "refused")).toBe(true); // a cut: the connections are refused, not held
  expect(down[0]!.at - started).toBeGreaterThan(100); // not before the lead-in
  expect(down[0]!.at - started).toBeLessThan(260);
  expect(down.at(-1)!.at - down[0]!.at).toBeGreaterThan(420); // out for cutMs, give or take a tick
  expect(down.at(-1)!.at - down[0]!.at).toBeLessThan(620);
  expect(
    ticks.filter((t) => t.at > down.at(-1)!.at).every((t) => t.reach === "ok"),
  ).toBe(true); // and back for good
  expect(result.phase).toMatchObject({
    name: "http",
    mode: "open",
    durationMs: 1_000,
  });
  expect(result.backlogPeak).toBeGreaterThan(20); // an event per 10 ms for 500 ms
  expect(result.backlogPeak).toBeLessThan(70);
  // 50 events at 4 net per tick are published about 125 ms after the restore; counted from the cut it would be over 600 ms
  expect(result.recoveryMs).toBeGreaterThan(60);
  expect(result.recoveryMs).toBeLessThan(450);
  expect(await reach(proxy.port)).toBe("ok");
});

test("sqs outage: the backlog it must be back to is the one read before the cut, and one that never gets there is NaN", async () => {
  const proxy = await proxied();
  // 40 events are always waiting; while the queue is out they pile up to 100; back, they fall by 20 a read and stop at 40, never at 0
  let level = 40;
  const backlog = async () =>
    (await reach(proxy.port, 30)) === "ok"
      ? (level = Math.max(40, level - 20))
      : (level = 100);
  const result = await runSqsOutage({
    sqsProxy: proxy,
    cutMs: 60,
    cutAfterMs: 30,
    phase: phaseOf(100),
    backlog,
    pollMs: 10,
    recoveryTimeoutMs: 1_000,
  });
  expect(result.backlogPeak).toBe(100);
  expect(result.recoveryMs).toBeGreaterThanOrEqual(0); // 80, 60, 40: back at the usual level, which is what counts
  expect(result.recoveryMs).toBeLessThan(200);

  // the usual level is the highest read in the lead-in (60, 50, 40...), not the last: back at 50, which is under 60, is back
  let lead = 70;
  let cut = false;
  let fell = 100;
  const sawtooth = async () => {
    if ((await reach(proxy.port, 30)) !== "ok") {
      cut = true;
      return (fell = 100);
    }
    return cut
      ? (fell = Math.max(50, fell - 20))
      : (lead = Math.max(0, lead - 10)); // 80, 60, 50 and it stays at 50
  };
  const settled = await runSqsOutage({
    sqsProxy: proxy,
    cutMs: 60,
    cutAfterMs: 30,
    phase: phaseOf(100),
    backlog: sawtooth,
    pollMs: 10,
    recoveryTimeoutMs: 1_000,
  });
  expect(settled.recoveryMs).toBeGreaterThanOrEqual(0);
  expect(settled.recoveryMs).toBeLessThan(300);

  let grows = 40;
  const never = await runSqsOutage({
    sqsProxy: proxy,
    cutMs: 60,
    cutAfterMs: 30,
    phase: phaseOf(100),
    backlog: async () => (grows += 5),
    pollMs: 10,
    recoveryTimeoutMs: 150,
  });
  expect(never.recoveryMs).toBeNaN();
  expect(never.backlogPeak).toBe(grows); // every read is higher than the last
  expect(await reach(proxy.port)).toBe("ok");
});

test("sqs outage: the proxy is back when the phase or the probe fails, and the failure is thrown", async () => {
  const proxy = await proxied();
  const failing = async (): Promise<PhaseResult> => {
    await Bun.sleep(30);
    throw new Error("the phase blew up");
  };
  await expect(
    runSqsOutage({
      sqsProxy: proxy,
      cutMs: 100,
      cutAfterMs: 10,
      phase: failing,
      backlog: async () => 0,
      pollMs: 10,
    }),
  ).rejects.toThrow("the phase blew up");
  expect(await reach(proxy.port)).toBe("ok");

  // fine before the cut, and a failure in the middle of it
  const blind = async (): Promise<number> => {
    if ((await reach(proxy.port, 30)) !== "ok")
      throw new Error("the database does not answer");
    return 0;
  };
  await expect(
    runSqsOutage({
      sqsProxy: proxy,
      cutMs: 200,
      cutAfterMs: 20,
      phase: phaseOf(50),
      backlog: blind,
      pollMs: 10,
    }),
  ).rejects.toThrow("the database does not answer");
  expect(await reach(proxy.port)).toBe("ok"); // it was dropped when the probe failed, and it is not any more
});

const tiny: Scenario = {
  name: "tiny",
  mode: "closed",
  async setup(ctx) {
    ctx.wallets.push({
      id: crypto.randomUUID(),
      playerId: crypto.randomUUID(),
    });
  },
  next: (ctx) => ({
    body: wagerBody({ wallet: ctx.wallets[0]!, kind: "BET", amount: "1.00" }),
  }),
};

// When the system runs in containers the switch is Docker (a container taken off the network, a container paused), and each change is a call
// that takes time: the scenario waits for it, so the cut lasts what it says and nothing is measured before the restore is real.
function slowSwitch(log: string[], takesMs: number) {
  return {
    async setMode(mode: "forward" | "drop" | "blackhole") {
      log.push(`${mode}:asked`);
      await Bun.sleep(takesMs);
      log.push(`${mode}:done`);
    },
  };
}

test("sqs outage: a switch that takes time is waited for: the backlog is not read for the recovery before the queue is really back", async () => {
  const log: string[] = [];
  const backlog = async () => {
    if (log.includes("forward:asked")) log.push("read");
    return 0;
  };
  await runSqsOutage({
    sqsProxy: slowSwitch(log, 60),
    cutMs: 80,
    cutAfterMs: 20,
    phase: phaseOf(250),
    backlog,
    pollMs: 10,
    recoveryTimeoutMs: 1_000,
  });
  expect(log.slice(0, 2)).toEqual(["drop:asked", "drop:done"]);
  expect(log.slice(2, 5)).toEqual(["forward:asked", "forward:done", "read"]); // no read between the request to restore and the restore
});

test("pg pause: a switch that takes time is waited for: the pause lasts what it says, counted from when it is real", async () => {
  const log: string[] = [];
  const at = new Map<string, number>();
  const pg = slowSwitch(log, 60);
  const timed = {
    setMode: async (mode: "forward" | "drop" | "blackhole") => {
      at.set(`${mode}:asked`, performance.now());
      await pg.setMode(mode);
      at.set(`${mode}:done`, performance.now());
    },
  };
  await runPgPause({
    pgProxy: timed,
    pauseMs: 100,
    phase: phaseOf(300),
    ready: async () => log.includes("forward:done"),
    pollMs: 10,
  });
  expect(log).toEqual([
    "blackhole:asked",
    "blackhole:done",
    "forward:asked",
    "forward:done",
  ]);
  expect(
    at.get("forward:asked")! - at.get("blackhole:done")!,
  ).toBeGreaterThanOrEqual(95);
});

test("pg pause counts 503 as backpressure and anything else 5xx as error", async () => {
  const proxy = await proxied();
  // A model of the app: it asks its database through the proxy and says 503 with Retry-After when the database does not answer; every fifth
  // request has a bug of its own and gets a 500.
  const sent = { created: 0, unavailable: 0, broken: 0, firstUnavailableAt: 0 };
  let calls = 0;
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await Bun.sleep(15); // the work of the app: it keeps the number of connections made to the proxy small
      if (++calls % 5 === 0) {
        sent.broken++;
        return Response.json({ error: "a bug" }, { status: 500 });
      }
      if ((await reach(proxy.port, 60)) === "ok") {
        sent.created++;
        return Response.json(
          { transactionId: crypto.randomUUID(), idempotentReplay: false },
          { status: 201 },
        );
      }
      sent.unavailable++;
      sent.firstUnavailableAt ||= performance.now();
      return Response.json(
        { error: "database unavailable" },
        { status: 503, headers: { "retry-after": "1" } },
      );
    },
  });
  closers.push(() => app.stop(true));
  const ctx = newContext([new ApiClient(`http://127.0.0.1:${app.port}`)], 3);

  const started = performance.now();
  const result = await runPgPause({
    pgProxy: proxy,
    pauseMs: 250,
    pauseAfterMs: 150,
    phase: () =>
      runPhase({
        scenario: tiny,
        ctx,
        warmupMs: 0,
        steadyMs: 700,
        cooldownMs: 0,
        load: { mode: "closed", concurrency: 8 },
      }),
    ready: async () => (await reach(proxy.port)) === "ok",
    pollMs: 10,
  });

  expect(sent.firstUnavailableAt - started).toBeGreaterThan(100); // not before the lead-in of 150 ms
  expect(sent.unavailable).toBeGreaterThan(5); // the pause was felt
  expect(sent.broken).toBeGreaterThan(5);
  // what the app answered is what the phase counted, but for a request per user that may have started in the last instant, past the window
  const near = (counted: number, answered: number) =>
    expect(Math.abs(counted - answered)).toBeLessThanOrEqual(8);
  near(result.backpressure, sent.unavailable);
  near(result.otherErrors, sent.broken);
  near(result.phase.byKind.ok, sent.created);
  expect(result.phase.requests).toBe(
    result.phase.byKind.ok + result.backpressure + result.otherErrors,
  ); // and nothing else came back
  expect(result.recoveryMs).toBeGreaterThanOrEqual(0);
  expect(result.recoveryMs).toBeLessThan(300);
  expect(await reach(proxy.port)).toBe("ok");
});

test("pg pause: recoveryMs is measured from the restore, and is NaN when the app never says it is ready", async () => {
  const proxy = await proxied();
  let firstAsk: number | undefined;
  const readyAfter150 = async () => {
    firstAsk ??= performance.now();
    return performance.now() - firstAsk >= 150;
  };
  const late = await runPgPause({
    pgProxy: proxy,
    pauseMs: 200,
    phase: phaseOf(100),
    ready: readyAfter150,
    pollMs: 10,
  });
  expect(late.recoveryMs).toBeGreaterThanOrEqual(150); // not from the phase or from the pause: 150 ms after the restore, which is when it first asked
  expect(late.recoveryMs).toBeLessThan(260);
  expect([late.backpressure, late.otherErrors]).toEqual([0, 0]); // the phase of the test sent nothing

  const never = await runPgPause({
    pgProxy: proxy,
    pauseMs: 30,
    phase: phaseOf(30),
    ready: async () => false,
    pollMs: 10,
    recoveryTimeoutMs: 100,
  });
  expect(never.recoveryMs).toBeNaN();
  expect(await reach(proxy.port)).toBe("ok");
});

test("pg pause: the connections are held and not refused, and the proxy is back when the phase fails", async () => {
  const proxy = await proxied();
  let during: Reach | undefined;
  const phase = async (): Promise<PhaseResult> => {
    await Bun.sleep(60); // the pause starts at once; by now the proxy holds what it is sent
    during = await reach(proxy.port, 40);
    throw new Error("the phase blew up");
  };
  await expect(
    runPgPause({
      pgProxy: proxy,
      pauseMs: 150,
      phase,
      ready: async () => true,
      pollMs: 10,
    }),
  ).rejects.toThrow("the phase blew up");
  expect(during).toBe("timeout"); // accepted and not answered: a paused database, not a dead one
  expect(await reach(proxy.port)).toBe("ok");
});

// A /metrics that says, on each scrape, the next text of a script (the last one for ever).
function scripted(texts: string[]) {
  let served = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(texts[Math.min(served++, texts.length - 1)]),
  });
  closers.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}/metrics`,
    scrapes: () => served,
  };
}
const metrics = (lag: number, pending: number, published: number) =>
  `outbox_lag_seconds ${lag}\noutbox_pending_total ${pending}\noutbox_published_total ${published}\n`;

test("outbox lag is the maximum of the scraped series", async () => {
  // under load the lag reached 9 s (the first scrape); after it the backlog drains in five scrapes
  const app = scripted([
    metrics(9, 50, 0),
    metrics(4, 20, 30),
    metrics(2, 8, 42),
    metrics(1, 3, 48),
    metrics(0.5, 1, 49),
    metrics(0, 0, 50),
  ]);
  const scraper = new MetricsScraper([app.url], 60_000);
  await scraper.scrapeNow(); // taken during the load, before runOutboxLag is called
  const result = await runOutboxLag({
    scraper,
    publishers: 3,
    pollMs: 20,
    timeoutMs: 5_000,
  });
  expect(result.maxLagS).toBe(9);
  expect(result.publishers).toBe(3);
  expect(app.scrapes()).toBe(6); // it read until it was drained, and not once more
  expect(result.drainMs).toBeGreaterThanOrEqual(70); // four waits of 20 ms between five readings
  expect(result.drainMs).toBeLessThan(500);
  expect(result.eventsPerSec).toBeCloseTo(
    (50 - 30) / (result.drainMs / 1000),
    6,
  ); // published since the call, over the time it took
});

test("outbox drain: drained only when every instance says nothing is pending, and a silent one is not drained", async () => {
  const quick = scripted([metrics(0, 0, 10)]);
  const slow = scripted([
    metrics(0, 3, 0),
    metrics(0, 2, 1),
    metrics(0, 1, 2),
    metrics(0, 0, 3),
  ]);
  const scraper = new MetricsScraper([quick.url, slow.url], 60_000);
  const result = await runOutboxLag({
    scraper,
    publishers: 1,
    pollMs: 10,
    timeoutMs: 5_000,
  });
  expect(slow.scrapes()).toBe(4);
  expect(result.drainMs).toBeGreaterThanOrEqual(25); // three waits of 10 ms
  expect(result.eventsPerSec).toBeCloseTo(3 / (result.drainMs / 1000), 6); // published on the second instance only; the first said 10 both times

  const silent = scripted(["outbox_lag_seconds 1\n"]); // it does not report outbox_pending_total at all
  const none = await runOutboxLag({
    scraper: new MetricsScraper([silent.url], 60_000),
    publishers: 1,
    pollMs: 10,
    timeoutMs: 100,
  });
  expect([none.drainMs, none.eventsPerSec]).toEqual([Number.NaN, Number.NaN]);
  expect(none.maxLagS).toBe(1);
  expect(silent.scrapes()).toBeGreaterThan(3); // it did not give up on the first silence

  const stuck = scripted([metrics(5, 7, 0)]); // it reports, and the backlog does not move
  const late = await runOutboxLag({
    scraper: new MetricsScraper([stuck.url], 60_000),
    publishers: 1,
    pollMs: 10,
    timeoutMs: 100,
  });
  expect([late.drainMs, late.eventsPerSec]).toEqual([Number.NaN, Number.NaN]);
  expect(stuck.scrapes()).toBeGreaterThan(3); // it kept looking until the time was out
});

test("outbox drain: a backlog that was already empty is drained at once, with nothing published", async () => {
  const app = scripted([metrics(0, 0, 120)]);
  const result = await runOutboxLag({
    scraper: new MetricsScraper([app.url], 60_000),
    publishers: 1,
    pollMs: 50,
  });
  expect(app.scrapes()).toBe(1);
  expect(result.drainMs).toBeLessThan(50);
  expect(result.eventsPerSec).toBe(0);
});

// What the app does with a command, as far as the path of the queue goes: a row for it, or the dead-letter queue.
const sqs = new SQSClient({
  region: "us-east-1",
  endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
function standInConsumer(
  queues: QueueSet,
  sql: SqlClient,
  o: { deadLetterEvery?: number } = {},
) {
  let running = true;
  let seen = 0;
  const kinds = new Map<string, string[]>(); // by wallet, in the order they were taken
  const loop = (async () => {
    while (running) {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queues.commands,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
          VisibilityTimeout: 30,
        }),
      );
      for (const message of Messages) {
        const d = JSON.parse(message.Body!).data;
        if (o.deadLetterEvery && ++seen % o.deadLetterEvery === 0) {
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: queues.dlq,
              MessageBody: message.Body!,
              MessageGroupId: d.walletId,
              MessageDeduplicationId: crypto.randomUUID(),
            }),
          );
          continue;
        }
        await sql.query(
          `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status) values ($1, $2, $3, $4, $5, $6, $7, $8, 'PROCESSED')`,
          [
            crypto.randomUUID(),
            d.providerId,
            d.externalTransactionId,
            d.idempotencyKey,
            d.walletId,
            d.kind,
            d.money.amount,
            d.money.currency,
          ],
        );
        kinds.set(d.walletId, [...(kinds.get(d.walletId) ?? []), d.kind]);
      }
      if (Messages.length)
        await sqs.send(
          new DeleteMessageBatchCommand({
            QueueUrl: queues.commands,
            Entries: Messages.map((m, i) => ({
              Id: String(i),
              ReceiptHandle: m.ReceiptHandle!,
            })),
          }),
        );
    }
  })();
  closers.push(async () => {
    running = false;
    await loop;
  });
  return { kinds };
}
async function pathBed(wallets: number) {
  await waitForInfra();
  const db = await openFixtureDatabase();
  closers.push(() => db.drop());
  const ids = [];
  for (let i = 0; i < wallets; i++)
    ids.push(await insertWallet(db.sql, { balance: "100.00", version: 1 }));
  return {
    sql: db.sql,
    queues: await createQueues(`l5-${crypto.randomUUID().slice(-10)}`),
    ids,
  };
}
const count = async (sql: SqlClient) =>
  (
    await sql.query<{ n: number }>(
      "select count(*)::int as n from wager_transactions",
    )
  )[0]!.n;

test("sqs path: each wallet gets BET and WIN of the same amount, in that order, and the run ends when every message has a row or is in the dlq", async () => {
  const { sql, queues, ids } = await pathBed(3);
  const consumer = standInConsumer(queues, sql);
  const result = await runSqsPath({
    queues,
    messages: 60,
    sql,
    pollMs: 50,
    timeoutMs: 60_000,
  });
  expect(result.dlq).toBe(0);
  expect(result.drainMs).toBeGreaterThan(0);
  expect(result.msgPerSec).toBeCloseTo(60 / (result.drainMs / 1000), 6);
  expect(await count(sql)).toBe(60);
  expect([...consumer.kinds.keys()].sort()).toEqual([...ids].sort());
  for (const kinds of consumer.kinds.values())
    expect(kinds).toEqual(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "BET" : "WIN")),
    ); // 10 pairs each, in order
  const [{ net }] = await sql.query<{ net: string }>(
    `select sum(case kind when 'WIN' then amount else -amount end)::text as net from wager_transactions`,
  );
  expect(Number(net)).toBe(0); // the wallets end where they began: the record of the client stays true
  expect(
    await sql.query(
      "select distinct amount::text as amount from wager_transactions",
    ),
  ).toEqual([{ amount: "1.00" }]); // small enough for any wallet with 10.00
});

test("sqs path: what ends in the dlq counts as drained, and is reported", async () => {
  const { sql, queues } = await pathBed(2);
  standInConsumer(queues, sql, { deadLetterEvery: 10 });
  const result = await runSqsPath({
    queues,
    messages: 40,
    sql,
    pollMs: 50,
    timeoutMs: 60_000,
  });
  expect(result.dlq).toBe(4);
  expect(await count(sql)).toBe(36);
  expect(Number.isFinite(result.drainMs)).toBe(true);
});

test("sqs path: the rows of an earlier run do not count as drained", async () => {
  const { sql, queues, ids } = await pathBed(1);
  for (let i = 0; i < 10; i++) {
    await sql.query(
      `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status) values ($1, 'provider-a', $2, $2, $3, 'BET', 1, 'BRL', 'PROCESSED')`,
      [crypto.randomUUID(), `l5-an-earlier-run-${i}`, ids[0]],
    );
  }
  const result = await runSqsPath({
    queues,
    messages: 4,
    sql,
    pollMs: 20,
    timeoutMs: 300,
  }); // nobody consumes: 10 rows are there, and none is of this run
  expect(result.drainMs).toBeNaN();
});

test("sqs path: without a consumer the queue does not drain, and the answer is NaN after the timeout", async () => {
  const { sql, queues } = await pathBed(1);
  const result = await runSqsPath({
    queues,
    messages: 4,
    sql,
    pollMs: 20,
    timeoutMs: 400,
  });
  expect([result.drainMs, result.msgPerSec, result.dlq]).toEqual([
    Number.NaN,
    Number.NaN,
    0,
  ]);
});

test("sqs path: it refuses what would leave a wallet changed, before sending anything", async () => {
  const { sql, queues } = await pathBed(1);
  await expect(runSqsPath({ queues, messages: 3, sql })).rejects.toThrow(
    RangeError,
  ); // BET and WIN come in pairs
  await expect(runSqsPath({ queues, messages: 0, sql })).rejects.toThrow(
    RangeError,
  );
  await sql.query("update wallets set balance = 9.99"); // no wallet with funds to bet on
  await expect(runSqsPath({ queues, messages: 4, sql })).rejects.toThrow(
    /wallets with funds/,
  );
  expect(await queueDepth(queues.commands)).toEqual({
    visible: 0,
    inFlight: 0,
    delayed: 0,
  }); // nothing was sent
});

const suite = useSuite({ instances: 3 });
needs("consumer", "submit")(
  "sqs path drains 3000 messages with an empty DLQ",
  async () => {
    const { apis, sql, queues } = await suite();
    for (let i = 0; i < 20; i++) await openWallet(apis[0]!, "1000.00"); // registered: the invariants of each are checked when the test ends
    const result = await runSqsPath({ queues, messages: 3_000, sql });
    expect(result.dlq).toBe(0);
    expect(Number.isFinite(result.drainMs)).toBe(true);
    expect(result.msgPerSec).toBeGreaterThan(0);
  },
  300_000,
);
