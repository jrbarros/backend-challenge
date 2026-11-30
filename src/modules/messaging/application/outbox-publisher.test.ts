import { expect, test } from "bun:test";
import { loadConfig } from "../../../config/config";
import { FaultInjector } from "../../../shared/fault-injector";
import { AppMetrics } from "../../observability/metrics";
import type {
  ClaimedEvent,
  OutboxClaimRepository,
} from "../infrastructure/outbox-claim.repository";
import type { BatchSender, SendOutcome } from "./batch-sender";
import { OutboxPublisher } from "./outbox-publisher";

function bed(
  send: (events: ClaimedEvent[]) => Promise<SendOutcome>,
  fault?: (point: string) => void,
  count = 30,
) {
  const events: ClaimedEvent[] = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    aggregateId: `wallet-${Math.floor(i / 10)}`,
    seq: String(i),
    eventType: "WalletBalanceChanged",
    payload: {},
    attempts: 0,
  }));
  const published: string[][] = [];
  const retried: string[][] = [];
  const failed: { ids: string[]; code: string }[] = [];
  const claims = {
    claim: async () => events,
    markPublished: async (ids: string[]) => {
      if (ids.length) published.push(ids);
      return ids.length;
    },
    scheduleRetry: async ({ ids }: { ids: string[] }) => {
      if (ids.length) retried.push(ids);
      return ids.length;
    },
    markFailed: async ({ ids, code }: { ids: string[]; code: string }) => {
      failed.push({ ids, code });
      return ids.length;
    },
  } as unknown as OutboxClaimRepository;
  const faults = new FaultInjector({ nodeEnv: "test" });
  if (fault) faults.hit = fault;
  const config = loadConfig({
    NODE_ENV: "test",
    APP_ROLES: "publisher",
    DATABASE_URL: "postgres://unused/unused",
    SQS_EVENTS_QUEUE_URL: "http://queue/events.fifo",
  });
  return {
    events,
    published,
    retried,
    failed,
    publisher: new OutboxPublisher({
      config,
      claims,
      sender: { send } as BatchSender,
      faults,
      metrics: new AppMetrics(),
    }),
  };
}

test("one wave combines successes, retries and permanent failures without marking an unaccepted event", async () => {
  const b = bed(async (events) => ({
    successful: events.slice(0, 8).map((e) => e.id),
    retry: [events[8]!.id],
    permanent: [{ id: events[9]!.id, code: "EVENT_TOO_LARGE" }],
  }));
  expect(await b.publisher.runOnce()).toEqual({
    claimed: 30,
    published: 24,
    retried: 3,
    failed: 3,
  });
  expect(b.published).toHaveLength(1);
  expect(b.retried).toEqual([["8", "18", "28"]]);
  expect(b.failed).toEqual([
    { ids: ["9", "19", "29"], code: "EVENT_TOO_LARGE" },
  ]);
  expect(b.published[0]).not.toContain("8");
  expect(b.published[0]).not.toContain("9");
});

test("a wave waits for every in-flight send even if another send throws, and records the known successes", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>((r) => {
    finish = r;
  });
  let settled = false;
  const b = bed(async (events) => {
    if (events[0]!.id === "0") throw new Error("unexpected sender error");
    await waiting;
    return { successful: events.map((e) => e.id), retry: [], permanent: [] };
  });
  const running = b.publisher
    .runOnce()
    .catch((e) => e)
    .finally(() => {
      settled = true;
    });
  await Bun.sleep(5);
  expect(settled).toBe(false);
  expect(b.published).toEqual([]);
  finish();
  expect((await running).message).toBe("unexpected sender error");
  expect(b.published).toHaveLength(1);
  expect(b.published[0]).toHaveLength(20);
  expect(b.published[0]).not.toContain("0");
});

test("a crash after sending leaves every acknowledgement of that wave for lease recovery", async () => {
  const b = bed(
    async (events) => ({
      successful: events.map((e) => e.id),
      retry: [],
      permanent: [],
    }),
    () => {
      throw new Error("crash");
    },
  );
  await expect(b.publisher.runOnce()).rejects.toThrow("crash");
  expect([b.published.length, b.retried.length, b.failed.length]).toEqual([
    0, 0, 0,
  ]);
});

test("fast sends are acknowledged and free their workers while a different call is still waiting", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>((r) => {
    finish = r;
  });
  const b = bed(async (events) => {
    if (events[0]!.id === "0") await waiting;
    return { successful: events.map((e) => e.id), retry: [], permanent: [] };
  });
  const running = b.publisher.runOnce();
  await Bun.sleep(25);
  try {
    expect(b.published.flat()).toHaveLength(20);
    expect(b.published.flat()).not.toContain("0");
  } finally {
    finish();
  }
  expect(await running).toEqual({
    claimed: 30,
    published: 30,
    retried: 0,
    failed: 0,
  });
});

test("one hundred promptly completed events take two grouped acknowledgements instead of ten", async () => {
  const b = bed(
    async (events) => ({
      successful: events.map((e) => e.id),
      retry: [],
      permanent: [],
    }),
    undefined,
    100,
  );
  expect(await b.publisher.runOnce()).toEqual({
    claimed: 100,
    published: 100,
    retried: 0,
    failed: 0,
  });
  expect(b.published.map((ids) => ids.length)).toEqual([50, 50]);
});
