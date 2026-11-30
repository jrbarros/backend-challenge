// The publisher against real Postgres and the real queues of LocalStack (plan 6, task 3): publishers are built in this process with fixed
// timings and rows are written by the owner as the financial transaction would write them. What the spec says, one test at a time: nothing is sent
// from a transaction, every event is sent at least once and in the order of its wallet the first time, a dead publisher is a lease that expires.
import { CreateQueueCommand } from "@aws-sdk/client-sqs";
import { afterAll, afterEach, expect } from "bun:test";
import { loadConfig } from "../../../src/config/config";
import { Database } from "../../../src/database/database";
import { BatchSender } from "../../../src/modules/messaging/application/batch-sender";
import { OutboxPublisher } from "../../../src/modules/messaging/application/outbox-publisher";
import { createSqsClient } from "../../../src/modules/messaging/application/sqs-client";
import {
  OutboxClaimRepository,
  type ClaimedEvent,
} from "../../../src/modules/messaging/infrastructure/outbox-claim.repository";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { FaultInjector } from "../../../src/shared/fault-injector";
import { appUrl } from "../../support/app-role";
import { groupBy, range, uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { TEST_SQS_PORT } from "../../support/compose-wait";
import { pollUntil } from "../../support/poll";
import type { SqlClient } from "../../support/sql";
import {
  createQueues,
  drainEvents,
  firstDeliveries,
  pollForAllEvents,
  type QueueSet,
  queueDepth,
} from "../../support/sqs-harness";
import { startTcpProxy, type TcpProxy } from "../../support/tcp-proxy";
import { sqs as adminSqs } from "../consumer/_app";
import { useSchemaDb } from "../schema/_db";

const schema = useSchemaDb();
const closers: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const close of closers.reverse()) await close().catch(() => undefined);
});
// A publisher of one test must not outlive it: all of them poll the same table, and one left running would send the events of the next test to
// the queue of this one.
const running: OutboxPublisher[] = [];
afterEach(async () => {
  for (const publisher of running.splice(0)) await publisher.stop();
});

interface Bed {
  owner: SqlClient;
  queues: QueueSet;
  db: Database;
  proxy?: TcpProxy;
  publisher(o?: {
    env?: Record<string, string>;
    onClaim?: (events: ClaimedEvent[], token: string) => void;
  }): { publisher: OutboxPublisher; metrics: AppMetrics };
}
// Queues of its own and a clean outbox: what was pending in an earlier test is marked published and deleted.
async function bed(
  o: { viaProxy?: boolean; onQuery?: (sql: string) => void } = {},
): Promise<Bed> {
  const s = await schema();
  await s.owner.query(
    "update outbox_messages set published_at = now() where published_at is null and failed_at is null",
  );
  await s.owner.query("delete from outbox_messages");
  const queues = await createQueues(`p-${uuid().slice(-12)}`);
  let proxy: TcpProxy | undefined;
  let endpoint = `http://127.0.0.1:${TEST_SQS_PORT}`;
  if (o.viaProxy) {
    proxy = await startTcpProxy({ host: "127.0.0.1", port: TEST_SQS_PORT });
    closers.push(() => proxy!.close());
    endpoint = `http://127.0.0.1:${proxy.port}`;
  }
  const db = await Database.create({
    databaseUrl: appUrl(s.url),
    poolMax: 5,
    acquireTimeoutMs: 3_000,
    lockTimeoutMs: 2_000,
    statementTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 15_000,
    onQuery: o.onQuery,
  });
  closers.push(() => db.close());
  return {
    owner: s.owner,
    queues,
    db,
    proxy,
    publisher(p = {}) {
      const config = loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        INSTANCE_ID: "publisher-test",
        APP_ROLES: "publisher",
        DATABASE_URL: appUrl(s.url),
        AWS_ENDPOINT_URL: endpoint,
        AWS_REGION: "us-east-1",
        SQS_EVENTS_QUEUE_URL: queues.events,
        OUTBOX_POLL_MS: "50",
        OUTBOX_LEASE_MS: "4000",
        ...p.env,
      });
      const client = createSqsClient(config, {
        requestTimeoutMs: config.timings.outboxRequestTimeoutMs,
        maxAttempts: 1,
      });
      const metrics = new AppMetrics();
      const publisher = new OutboxPublisher({
        config,
        claims: new OutboxClaimRepository(db),
        sender: new BatchSender(client, queues.events),
        faults: new FaultInjector({ nodeEnv: "test" }),
        metrics,
        onClaim: p.onClaim,
      });
      running.push(publisher);
      closers.push(async () => {
        await publisher.stop();
        client.destroy();
      });
      return { publisher, metrics };
    },
  };
}
// An event as the financial transaction writes it: the envelope of section 11 as the payload, ascending walletVersion per aggregate.
const written: Map<string, number> = new Map();
async function write(
  owner: SqlClient,
  aggregateId: string,
  o: { blob?: number } = {},
): Promise<string> {
  const id = uuid();
  const walletVersion = (written.get(aggregateId) ?? 0) + 1;
  written.set(aggregateId, walletVersion);
  const envelope = {
    eventId: id,
    eventType: "WalletBalanceChanged",
    aggregateId,
    correlationId: "c",
    occurredAt: new Date().toISOString(),
    version: 1,
    data: { walletVersion, ...(o.blob ? { blob: "x".repeat(o.blob) } : {}) },
  };
  await owner.query(
    `insert into outbox_messages (id, aggregate_id, event_type, payload) values ($1, $2, 'WalletBalanceChanged', $3::jsonb)`,
    [id, aggregateId, JSON.stringify(envelope)],
  );
  return id;
}
const pending = async (owner: SqlClient) =>
  (
    await owner.query<{ n: number }>(
      "select count(*)::int as n from outbox_messages where published_at is null and failed_at is null",
    )
  )[0]!.n;
const counter = async (m: AppMetrics, name: string) =>
  Number(new RegExp(`^${name} (\\d+)$`, "m").exec(await m.render())?.[1] ?? 0);

needs("outbox")(
  "a committed event is published and marked, and the event on the queue is the one that was stored",
  async () => {
    const b = await bed();
    const aggregate = uuid();
    const id = await write(b.owner, aggregate);
    const { publisher, metrics } = b.publisher();
    publisher.start();
    const [received] = await pollForAllEvents(b.queues.events, [id]);
    expect([
      received!.eventId,
      received!.aggregateId,
      received!.data.walletVersion,
    ]).toEqual([id, aggregate, 1]);
    await pollUntil(async () => (await pending(b.owner)) === 0, {
      timeoutMs: 10_000,
      intervalMs: 50,
      description: "the event to be marked",
    });
    const [row] = await b.owner.query<{
      published_at: Date | null;
      lease_token: string | null;
    }>("select published_at, lease_token from outbox_messages where id = $1", [
      id,
    ]);
    expect([row!.published_at !== null, row!.lease_token]).toEqual([
      true,
      null,
    ]);
    expect(await counter(metrics, "outbox_published_total")).toBe(1);
  },
);

needs("outbox")(
  "I-4.1: two publishers over one outbox publish 200 events of 20 aggregates, each row claimed under one token, no event sent twice",
  async () => {
    const b = await bed();
    const aggregates = range(20).map(() => uuid());
    const ids: string[] = [];
    for (const k of range(10))
      for (const a of aggregates) ids.push(await write(b.owner, a));
    const claims: { ids: string[]; token: string }[] = [];
    const onClaim = (events: ClaimedEvent[], token: string) =>
      void claims.push({ ids: events.map((e) => e.id), token });
    for (const p of [b.publisher({ onClaim }), b.publisher({ onClaim })])
      p.publisher.start();
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 60_000,
    });
    await pollUntil(async () => (await pending(b.owner)) === 0, {
      timeoutMs: 20_000,
      intervalMs: 50,
      description: "the outbox to be fully marked",
    });
    const claimed = claims.flatMap((c) => c.ids);
    expect([claimed.length, new Set(claimed).size]).toEqual([200, 200]); // every row claimed once: no row under two tokens
    expect(received.length).toBe(200);
    expect(new Set(received.map((e) => e.eventId)).size).toBe(200); // and none sent twice
    expect((await drainEvents(b.queues.events, { idleMs: 500 })).length).toBe(
      0,
    );
  },
);

needs("outbox")(
  "I-4.5: three wallets of thirty events, written interleaved and published by two publishers, are delivered the first time in the order of their wallet",
  async () => {
    const b = await bed();
    const wallets = [uuid(), uuid(), uuid()];
    const ids: string[] = [];
    for (const k of range(30))
      for (const w of wallets) ids.push(await write(b.owner, w));
    for (const p of [b.publisher(), b.publisher()]) p.publisher.start();
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 60_000,
    });
    for (const [, events] of groupBy(
      firstDeliveries(received),
      (e) => e.aggregateId,
    )) {
      const versions = events.map((e) => e.data.walletVersion as number);
      expect(versions).toEqual(range(30).map((i) => i + 1));
    }
  },
);

needs("outbox")(
  "a head in backoff holds back its wallet: the later events are not published until it is due, and then all go in order",
  async () => {
    const b = await bed();
    const held = uuid();
    const heldIds = [
      await write(b.owner, held),
      await write(b.owner, held),
      await write(b.owner, held),
    ];
    const freeId = await write(b.owner, uuid());
    await b.owner.query(
      `update outbox_messages set next_attempt_at = now() + interval '2500 milliseconds' where id = $1`,
      [heldIds[0]],
    );
    b.publisher().publisher.start();
    const first = await pollForAllEvents(b.queues.events, [freeId]);
    expect(first.map((e) => e.eventId)).toEqual([freeId]);
    await Bun.sleep(1_200);
    expect((await queueDepth(b.queues.events)).visible).toBe(0); // the three of the held wallet are still waiting for their head
    const later = await pollForAllEvents(b.queues.events, heldIds, {
      timeoutMs: 20_000,
    });
    expect(
      later.filter((e) => heldIds.includes(e.eventId)).map((e) => e.eventId),
    ).toEqual(heldIds);
  },
);

needs("outbox")(
  "I-4.2: events claimed by a publisher that then died are published by the running one when the lease ends, with the same ids, and nothing that was not written",
  async () => {
    const b = await bed();
    const aggregate = uuid();
    const ids = [
      await write(b.owner, aggregate),
      await write(b.owner, aggregate),
      await write(b.owner, aggregate),
    ];
    const dead = await new OutboxClaimRepository(b.db).claim({
      token: uuid(),
      leaseMs: 800,
      maxTotal: 100,
      maxPerAggregate: 10,
    }); // taken by hand, never sent: a crashed publisher
    expect(dead.map((e) => e.id)).toEqual(ids);
    b.publisher().publisher.start();
    await Bun.sleep(300);
    expect((await queueDepth(b.queues.events)).visible).toBe(0); // the lease is alive: the running publisher leaves them alone
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 20_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
    await pollUntil(async () => (await pending(b.owner)) === 0, {
      timeoutMs: 10_000,
      intervalMs: 50,
      description: "the takeover to be marked",
    });
  },
);

needs("outbox")(
  "I-6.2: events written while no publisher runs are published when one starts",
  async () => {
    const b = await bed();
    const ids = [
      await write(b.owner, uuid()),
      await write(b.owner, uuid()),
      await write(b.owner, uuid()),
    ];
    await Bun.sleep(300); // a restart: the outbox only grew
    b.publisher().publisher.start();
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 20_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
  },
);

needs("outbox")(
  "an event of 300 KB fails permanently and releases its wallet: the event behind it is published, and the failure is counted",
  async () => {
    const b = await bed();
    const aggregate = uuid();
    const big = await write(b.owner, aggregate, { blob: 300_000 });
    const behind = await write(b.owner, aggregate);
    const { publisher, metrics } = b.publisher();
    publisher.start();
    const received = await pollForAllEvents(b.queues.events, [behind], {
      timeoutMs: 20_000,
    });
    expect(received.map((e) => e.eventId)).toEqual([behind]);
    await publisher.stop(); // delivery can precede the grouped database mark; finish the cycle before checking its terminal state
    const [row] = await b.owner.query<{
      failed_at: Date | null;
      failure_code: string | null;
      published_at: Date | null;
    }>(
      "select failed_at, failure_code, published_at from outbox_messages where id = $1",
      [big],
    );
    expect([
      row!.failed_at !== null,
      row!.failure_code,
      row!.published_at,
    ]).toEqual([true, "EVENT_TOO_LARGE", null]);
    expect(await counter(metrics, "outbox_failed_total")).toBe(1);
  },
);

needs("outbox")(
  "an events queue that is out leaves the rows pending, with their attempts rising and the publisher alive; they are published when it is back",
  async () => {
    const b = await bed({ viaProxy: true });
    const ids = [await write(b.owner, uuid()), await write(b.owner, uuid())];
    b.proxy!.setMode("drop");
    b.publisher().publisher.start();
    await pollUntil(
      async () =>
        (
          await b.owner.query<{ n: number }>(
            "select count(*)::int as n from outbox_messages where attempts > 0 and published_at is null",
          )
        )[0]!.n === 2,
      {
        timeoutMs: 15_000,
        intervalMs: 100,
        description: "the attempts to rise",
      },
    );
    expect(await pending(b.owner)).toBe(2);
    b.proxy!.setMode("forward");
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 30_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
  },
);

// Found by the load run too: one call for each wallet, with many wallets, is a call for one or two events, and the publishers fell behind.
needs("outbox")(
  "a claim over many wallets goes in calls of ten entries: a hundred events of a hundred wallets are ten calls, and the events of one wallet are never split across two",
  async () => {
    const b = await bed();
    const { publisher, metrics } = b.publisher();
    const calls = () => counter(metrics, "outbox_batch_send_seconds_count");
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push(await write(b.owner, uuid()));
    expect(await publisher.runOnce()).toEqual({
      claimed: 100,
      published: 100,
      retried: 0,
      failed: 0,
    });
    expect(await calls()).toBe(10);
    // three wallets of six events: 18 entries would fit in two calls, but a wallet stays whole, and two of them (12 entries) do not fit in one
    for (const wallet of [uuid(), uuid(), uuid()])
      for (let k = 0; k < 6; k++) ids.push(await write(b.owner, wallet));
    expect(await publisher.runOnce()).toEqual({
      claimed: 18,
      published: 18,
      retried: 0,
      failed: 0,
    });
    expect(await calls()).toBe(13);
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 30_000,
    });
    for (const [, events] of groupBy(
      firstDeliveries(received),
      (e) => e.aggregateId,
    )) {
      const versions = events.map((e) => e.data.walletVersion as number);
      expect(versions).toEqual([...versions].sort((x, y) => x - y)); // and each wallet arrives in its order
    }
  },
  60_000,
);

// Found by the load run: with the queue cut and a backlog of tens of thousands, each event waits its own backoff but there are always others that
// are due, so a publisher went through the backlog at full speed, claiming and rescheduling, and HTTP paid for it in the database.
needs("outbox")(
  "with the events queue out and a backlog larger than a claim, a publisher does not go through the backlog at full speed: a cycle that publishes nothing is followed by a pause that grows, and everything is sent when the queue is back",
  async () => {
    const b = await bed({ viaProxy: true });
    const ids: string[] = [];
    for (let i = 0; i < 400; i++) ids.push(await write(b.owner, uuid())); // 400 wallets of one event: with a claim of 20 there is always something due
    b.proxy!.setMode("drop");
    const cycles: number[] = [];
    const started = performance.now();
    b.publisher({
      env: { OUTBOX_CLAIM_BATCH: "20" },
      onClaim: (events) =>
        void (
          events.length > 0 &&
          cycles.push(Math.round(performance.now() - started))
        ),
    }).publisher.start();
    await Bun.sleep(3_000);
    // 200 ms, then twice as long each time: cycles at about 0, 0.2, 0.6 and 1.4 s, and the next past 3 s. Without the pause there are dozens.
    expect({
      cycles,
      enough: cycles.length >= 3,
      few: cycles.length <= 6,
    }).toEqual({ cycles, enough: true, few: true });
    b.proxy!.setMode("forward");
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 60_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
  },
  120_000,
);

// Found by the load run: the publishers of three instances stopped for good, one after the other, each waiting for an answer of the queue that
// never came. The SDK had only written a warning when the time of the request passed.
needs("outbox")(
  "a call to the queue that never answers does not hold the publisher: it gives up in the time of a request, the events are tried again, and they are sent when the queue answers",
  async () => {
    const b = await bed({ viaProxy: true });
    const ids = [await write(b.owner, uuid()), await write(b.owner, uuid())];
    b.proxy!.setMode("blackhole"); // the connection is taken and nothing ever comes back
    const { publisher } = b.publisher(); // with a lease of 4 s a request has one second
    const cycle = await Promise.race([
      publisher.runOnce(),
      Bun.sleep(6_000).then(() => "still waiting" as const),
    ]);
    expect(cycle).toEqual({ claimed: 2, published: 0, retried: 2, failed: 0 });
    b.proxy!.setMode("forward");
    publisher.start();
    const received = await pollForAllEvents(b.queues.events, ids, {
      timeoutMs: 30_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
  },
  60_000,
);

needs("outbox")(
  "runOnce claims, sends and marks one cycle and says how it went; stop finishes the cycle and a second stop is harmless",
  async () => {
    const b = await bed();
    const aggregate = uuid();
    const ids = [
      await write(b.owner, aggregate),
      await write(b.owner, aggregate),
    ];
    const { publisher } = b.publisher();
    expect(await publisher.runOnce()).toEqual({
      claimed: 2,
      published: 2,
      retried: 0,
      failed: 0,
    });
    expect(await publisher.runOnce()).toEqual({
      claimed: 0,
      published: 0,
      retried: 0,
      failed: 0,
    });
    expect((await pollForAllEvents(b.queues.events, ids)).length).toBe(2);
    publisher.start();
    await publisher.stop();
    await publisher.stop();
  },
);

needs("outbox")(
  "I-4.8: a process whose events queue is the commands queue exits 1 naming the variable, and so does one whose events queue is not FIFO",
  async () => {
    const s = await schema();
    const queues = await createQueues(`p-${uuid().slice(-12)}`);
    const standard = (
      await adminSqs.send(
        new CreateQueueCommand({ QueueName: `p-standard-${uuid().slice(-8)}` }),
      )
    ).QueueUrl!.replace(/^(https?:\/\/)[^/]+/, `$1127.0.0.1:${TEST_SQS_PORT}`);
    const run = async (events: string) => {
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "test",
        PORT: String(30_000 + Math.floor(Math.random() * 20_000)),
        INSTANCE_ID: "i-48",
        APP_ROLES: "publisher",
        DATABASE_URL: appUrl(s.url),
        AWS_ENDPOINT_URL: `http://127.0.0.1:${TEST_SQS_PORT}`,
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        SQS_COMMAND_QUEUE_URL: queues.commands,
        SQS_DLQ_URL: queues.dlq,
        SQS_EVENTS_QUEUE_URL: events,
      };
      const proc = Bun.spawn([process.execPath, "src/main.ts"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
      const [err, code] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      return { code, err };
    };
    const same = await run(queues.commands);
    expect([
      same.code,
      same.err.includes("SQS_EVENTS_QUEUE_URL"),
      same.err.includes("SQS_COMMAND_QUEUE_URL"),
    ]).toEqual([1, true, true]);
    const notFifo = await run(standard);
    expect([
      notFifo.code,
      notFifo.err.includes("SQS_EVENTS_QUEUE_URL"),
      /fifo/i.test(notFifo.err),
    ]).toEqual([1, true, true]);
  },
);

needs("outbox")(
  "grouped acknowledgements publish every event in wallet order against the real queue",
  async () => {
    const statements: string[] = [];
    const b = await bed({ onQuery: (sql) => statements.push(sql) });
    const ids: string[] = [];
    for (const aggregate of range(10).map(() => uuid())) {
      for (const _ of range(10)) ids.push(await write(b.owner, aggregate));
    }
    const { publisher } = b.publisher();
    expect(await publisher.runOnce()).toEqual({
      claimed: 100,
      published: 100,
      retried: 0,
      failed: 0,
    });
    const marks = statements.filter((sql) =>
      sql.startsWith("update outbox_messages set published_at"),
    ).length;
    expect(marks).toBeGreaterThan(0);
    expect(marks).toBeLessThanOrEqual(10); // exact coalescing depends on queue response times; the deterministic test covers two marks for ten promptly completed calls
    const received = firstDeliveries(
      await pollForAllEvents(b.queues.events, ids),
    );
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(ids));
    for (const events of groupBy(received, (e) => e.aggregateId).values()) {
      expect(events.map((e) => e.data.walletVersion)).toEqual(
        range(10).map((i) => i + 1),
      );
    }
  },
);
