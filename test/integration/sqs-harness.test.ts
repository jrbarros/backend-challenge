import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { beforeAll, expect, test } from "bun:test";
import {
  groupBy,
  range,
  uuid,
  wagerBody,
  wagerMessage,
} from "../support/builders";
import { TEST_SQS_PORT, waitForSqs } from "../support/compose-wait";
import { pollUntil } from "../support/poll";
import {
  createQueues,
  drainEvents,
  firstDeliveries,
  pollForAllEvents,
  queueDepth,
  sendWagerMessage,
  waitForEmptyQueue,
} from "../support/sqs-harness";

// What the tests check the harness against: a client of their own.
const raw = new SQSClient({
  region: "us-east-1",
  endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
beforeAll(() => waitForSqs());

const freshQueues = () => createQueues(`h-${uuid().slice(-12)}`);
const wallet = { id: "wallet-1", playerId: "player-1" };
const attributes = async (url: string) =>
  (
    await raw.send(
      new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }),
    )
  ).Attributes ?? {};
const receiveRaw = (url: string) =>
  raw.send(
    new ReceiveMessageCommand({
      QueueUrl: url,
      MaxNumberOfMessages: 10,
      VisibilityTimeout: 30,
      MessageSystemAttributeNames: ["All"],
    }),
  );

const event = (n: number, aggregateId = "wallet-1") => ({
  eventId: `ev-${n}`,
  eventType: "WalletBalanceChanged",
  aggregateId,
  correlationId: "corr-1",
  occurredAt: new Date().toISOString(),
  version: 1,
  data: { n },
});
// The app publishes with its own dedup ids; here every call is a new delivery, so a duplicate really is delivered twice.
const publish = (url: string, e: ReturnType<typeof event>) =>
  raw.send(
    new SendMessageCommand({
      QueueUrl: url,
      MessageBody: JSON.stringify(e),
      MessageGroupId: e.aggregateId,
      MessageDeduplicationId: `${e.eventId}-${uuid()}`,
    }),
  );

test("createQueues makes three FIFO queues named after the prefix; the commands queue redrives to the dlq after 50 receives", async () => {
  const prefix = `h-${uuid().slice(-12)}`;
  const q = await createQueues(prefix);
  expect(q.commands).toMatch(/^http:\/\/127\.0\.0\.1:14566\//); // by address, whatever host name LocalStack puts in the url
  expect(q.commands).toMatch(new RegExp(`/${prefix}-commands\\.fifo$`));
  expect(q.dlq).toMatch(new RegExp(`/${prefix}-dlq\\.fifo$`));
  expect(q.events).toMatch(new RegExp(`/${prefix}-events\\.fifo$`));
  for (const url of [q.commands, q.dlq, q.events])
    expect((await attributes(url)).FifoQueue).toBe("true");
  const redrive = JSON.parse((await attributes(q.commands)).RedrivePolicy!);
  expect(Number(redrive.maxReceiveCount)).toBe(50);
  expect(redrive.deadLetterTargetArn).toBe((await attributes(q.dlq)).QueueArn);
});

test("two queue sets are isolated", async () => {
  const [a, b] = await Promise.all([freshQueues(), freshQueues()]);
  expect(
    new Set([a.commands, a.dlq, a.events, b.commands, b.dlq, b.events]).size,
  ).toBe(6);
  await sendWagerMessage(
    a,
    wagerMessage(wagerBody({ wallet, kind: "BET", amount: "1.00" })),
  );
  await pollUntil(async () => (await queueDepth(a.commands)).visible === 1, {
    timeoutMs: 5_000,
    intervalMs: 50,
    description: "the message in set A",
  });
  expect(await queueDepth(b.commands)).toEqual({
    visible: 0,
    inFlight: 0,
    delayed: 0,
  });
  expect((await queueDepth(a.dlq)).visible).toBe(0);
});

test("the same body can be sent 5 times to a FIFO queue and all 5 arrive", async () => {
  const q = await freshQueues();
  const message = wagerMessage(
    wagerBody({ wallet, kind: "BET", amount: "1.00", externalId: "same" }),
  );
  for (const _ of range(5)) await sendWagerMessage(q, message);
  await pollUntil(async () => (await queueDepth(q.commands)).visible === 5, {
    timeoutMs: 5_000,
    intervalMs: 50,
    description: "five messages",
  });
});

test("an explicit dedupId is deduplicated by the queue", async () => {
  const q = await freshQueues();
  const message = wagerMessage(
    wagerBody({ wallet, kind: "BET", amount: "1.00" }),
  );
  await sendWagerMessage(q, message, { dedupId: "same-id" });
  await sendWagerMessage(q, message, { dedupId: "same-id" });
  await sendWagerMessage(q, message, { dedupId: "other-id" });
  await pollUntil(async () => (await queueDepth(q.commands)).visible === 2, {
    timeoutMs: 5_000,
    intervalMs: 50,
    description: "two messages: one duplicate was dropped",
  });
});

test("a command is sent with the walletId as group id and the message as its JSON body", async () => {
  const q = await freshQueues();
  const message = wagerMessage(
    wagerBody({ wallet, kind: "WIN", amount: "3.00" }),
  );
  await sendWagerMessage(q, message);
  const received = await pollUntil(
    async () => (await receiveRaw(q.commands)).Messages?.[0],
    { timeoutMs: 5_000, intervalMs: 50, description: "the message" },
  );
  expect(received.Attributes?.MessageGroupId).toBe("wallet-1");
  expect(JSON.parse(received.Body!)).toEqual(message);
});

test("queueDepth counts visible, in-flight and delayed messages", async () => {
  const q = await freshQueues();
  expect(await queueDepth(q.commands)).toEqual({
    visible: 0,
    inFlight: 0,
    delayed: 0,
  });
  await sendWagerMessage(
    q,
    wagerMessage(wagerBody({ wallet, kind: "BET", amount: "1.00" })),
  );
  await pollUntil(async () => (await queueDepth(q.commands)).visible === 1, {
    timeoutMs: 5_000,
    intervalMs: 50,
    description: "one visible message",
  });
  await receiveRaw(q.commands); // received and not deleted: in flight
  await pollUntil(async () => (await queueDepth(q.commands)).inFlight === 1, {
    timeoutMs: 5_000,
    intervalMs: 50,
    description: "one message in flight",
  });
  expect(await queueDepth(q.commands)).toEqual({
    visible: 0,
    inFlight: 1,
    delayed: 0,
  });

  const slow = await raw.send(
    new CreateQueueCommand({
      QueueName: `h-${uuid().slice(-12)}-delay.fifo`,
      Attributes: { FifoQueue: "true", DelaySeconds: "30" },
    }),
  );
  await raw.send(
    new SendMessageCommand({
      QueueUrl: slow.QueueUrl!,
      MessageBody: "{}",
      MessageGroupId: "g",
      MessageDeduplicationId: uuid(),
    }),
  );
  await pollUntil(
    async () => (await queueDepth(slow.QueueUrl!)).delayed === 1,
    { timeoutMs: 5_000, intervalMs: 50, description: "one delayed message" },
  );
});

test("drainEvents returns the events in receive order, parsed, and leaves the queue empty", async () => {
  const q = await freshQueues();
  for (const n of range(12)) await publish(q.events, event(n));
  const events = await drainEvents(q.events, { idleMs: 600 });
  expect(events.map((e) => e.eventId)).toEqual(range(12).map((n) => `ev-${n}`));
  expect(events[3]).toMatchObject({
    eventType: "WalletBalanceChanged",
    aggregateId: "wallet-1",
    data: { n: 3 },
  });
  expect(await queueDepth(q.events)).toEqual({
    visible: 0,
    inFlight: 0,
    delayed: 0,
  });
  expect(await drainEvents(q.events, { idleMs: 300 })).toEqual([]);
});

test("drainEvents gives up only after the queue stayed empty for idleMs", async () => {
  const q = await freshQueues();
  const started = performance.now();
  expect(await drainEvents(q.events, { idleMs: 2_500 })).toEqual([]);
  expect(performance.now() - started).toBeGreaterThanOrEqual(2_500);
});

test("drainEvents keeps waiting while events keep arriving: the idle time counts from the last one", async () => {
  const q = await freshQueues();
  await publish(q.events, event(1));
  const draining = drainEvents(q.events, { idleMs: 2_200 });
  await Bun.sleep(1_800);
  await publish(q.events, event(2));
  await Bun.sleep(1_700);
  await publish(q.events, event(3)); // 3.5 s after the start, but only 1.7 s after the previous event: still inside idleMs
  expect((await draining).map((e) => e.eventId)).toEqual([
    "ev-1",
    "ev-2",
    "ev-3",
  ]);
});

test("drainEvents keeps the order inside each group", async () => {
  const q = await freshQueues();
  for (const n of range(6))
    await publish(q.events, event(n, n % 2 === 0 ? "wallet-a" : "wallet-b"));
  const events = await drainEvents(q.events, { idleMs: 600 });
  const byWallet = groupBy(events, (e) => e.aggregateId);
  expect(byWallet.get("wallet-a")!.map((e) => e.eventId)).toEqual([
    "ev-0",
    "ev-2",
    "ev-4",
  ]);
  expect(byWallet.get("wallet-b")!.map((e) => e.eventId)).toEqual([
    "ev-1",
    "ev-3",
    "ev-5",
  ]);
});

test("pollForAllEvents waits for every expected id and keeps the duplicates", async () => {
  const q = await freshQueues();
  await publish(q.events, event(1));
  await publish(q.events, event(1)); // a duplicate delivery
  const waiting = pollForAllEvents(q.events, ["ev-1", "ev-2"], {
    timeoutMs: 8_000,
  });
  await Bun.sleep(700);
  await publish(q.events, event(2));
  const events = await waiting;
  expect(events.map((e) => e.eventId)).toEqual(["ev-1", "ev-1", "ev-2"]);
  expect(firstDeliveries(events).map((e) => e.eventId)).toEqual([
    "ev-1",
    "ev-2",
  ]);
});

test("pollForAllEvents names the missing ids when the time runs out", async () => {
  const q = await freshQueues();
  await publish(q.events, event(1));
  await expect(
    pollForAllEvents(q.events, ["ev-1", "ev-9"], { timeoutMs: 1_500 }),
  ).rejects.toThrow(/ev-9/);
});

test("firstDeliveries keeps the first occurrence of each eventId, in order", () => {
  const events = [event(1), event(2), event(1), event(3), event(2)];
  expect(firstDeliveries(events).map((e) => e.eventId)).toEqual([
    "ev-1",
    "ev-2",
    "ev-3",
  ]);
  expect(firstDeliveries([])).toEqual([]);
});

test("waitForEmptyQueue returns when nothing is visible, in flight or delayed, and says what is left when the time runs out", async () => {
  const q = await freshQueues();
  await waitForEmptyQueue(q.commands, { timeoutMs: 2_000 }); // empty from the start
  await sendWagerMessage(
    q,
    wagerMessage(wagerBody({ wallet, kind: "BET", amount: "1.00" })),
  );
  const waiting = waitForEmptyQueue(q.commands, { timeoutMs: 10_000 });
  await Bun.sleep(300);
  const message = await pollUntil(
    async () => (await receiveRaw(q.commands)).Messages?.[0],
    { timeoutMs: 5_000, intervalMs: 50, description: "the message" },
  );
  expect(
    await Promise.race([
      waiting.then(() => "empty"),
      Bun.sleep(600).then(() => "waiting"),
    ]),
  ).toBe("waiting"); // in flight is not empty
  await raw.send(
    new DeleteMessageCommand({
      QueueUrl: q.commands,
      ReceiptHandle: message.ReceiptHandle!,
    }),
  );
  await waiting;

  await sendWagerMessage(
    q,
    wagerMessage(wagerBody({ wallet, kind: "BET", amount: "1.00" })),
  );
  await expect(
    waitForEmptyQueue(q.commands, { timeoutMs: 700 }),
  ).rejects.toThrow(/still has messages: visible 1, in flight 0, delayed 0/);

  const slow = await raw.send(
    new CreateQueueCommand({
      QueueName: `h-${uuid().slice(-12)}-delay.fifo`,
      Attributes: { FifoQueue: "true", DelaySeconds: "30" },
    }),
  );
  await raw.send(
    new SendMessageCommand({
      QueueUrl: slow.QueueUrl!,
      MessageBody: "{}",
      MessageGroupId: "g",
      MessageDeduplicationId: uuid(),
    }),
  );
  await pollUntil(
    async () => (await queueDepth(slow.QueueUrl!)).delayed === 1,
    { timeoutMs: 5_000, intervalMs: 50, description: "one delayed message" },
  );
  await expect(
    waitForEmptyQueue(slow.QueueUrl!, { timeoutMs: 500 }),
  ).rejects.toThrow(/delayed 1/); // a delayed message is not empty either
});
