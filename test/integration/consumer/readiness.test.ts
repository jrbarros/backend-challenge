// The readiness check of the commands queue (plan 5, task 6): an instance with the consumer role says whether its queue answers, within a second
// and a half, with one attempt, and never creates a queue to find out.
import { ListQueuesCommand } from "@aws-sdk/client-sqs";
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { useSuite } from "../../concurrency/_setup";
import { sqs } from "./_app";

const suite = useSuite({
  instances: 2,
  proxies: true,
  rolesPerInstance: [["http", "consumer"], ["http"]],
});
const queueList = async () =>
  (
    (await sqs.send(new ListQueuesCommand({ MaxResults: 1000 }))).QueueUrls ??
    []
  ).sort();

needs("consumer", "health")(
  "with the consumer role the queue is checked, and it is up",
  async () => {
    const { apis } = await suite();
    const ready = await apis[0]!.health("ready");
    expect([ready.status, ready.body.checks["sqs:transactions"]]).toEqual([
      200,
      "up",
    ]);
  },
);

needs("consumer", "health")(
  "an instance without the consumer role has no such check",
  async () => {
    const { apis } = await suite();
    const ready = await apis[1]!.health("ready");
    expect([ready.status, "sqs:transactions" in ready.body.checks]).toEqual([
      200,
      false,
    ]);
  },
);

needs("consumer", "health")(
  "with the queue cut it says down within 1500 ms and ready is 503 while live stays 200; when it is back, ready is 200 again",
  async () => {
    const { apis, proxies } = await suite();
    proxies!.sqs.setMode("blackhole"); // the worst case: connections that are accepted and never answered
    try {
      const started = performance.now();
      const ready = await apis[0]!.health("ready");
      expect([ready.status, ready.body.checks["sqs:transactions"]]).toEqual([
        503,
        "down",
      ]);
      expect(performance.now() - started).toBeLessThan(1_500);
      expect((await apis[0]!.health("live")).status).toBe(200);
      expect((await apis[1]!.health("ready")).status).toBe(200); // the instance that does not consume does not care
    } finally {
      proxies!.sqs.setMode("forward");
    }
    await pollUntil(
      async () => (await apis[0]!.health("ready")).status === 200,
      {
        timeoutMs: 15_000,
        intervalMs: 200,
        description: "ready after the queue came back",
      },
    );
  },
);

needs("consumer", "health")(
  "the probe creates no queue: the list of queues is the same before and after many readiness calls, also with the queue cut",
  async () => {
    const { apis, proxies } = await suite();
    const before = await queueList();
    for (let i = 0; i < 5; i++) await apis[0]!.health("ready");
    proxies!.sqs.setMode("drop");
    try {
      for (let i = 0; i < 3; i++) await apis[0]!.health("ready");
    } finally {
      proxies!.sqs.setMode("forward");
    }
    expect(await queueList()).toEqual(before);
  },
);
