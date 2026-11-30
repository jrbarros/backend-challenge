// The batch sender against the ANSWERS of SendMessageBatch (plan 6, task 2). This is the one file where the SQS client is a fake, on purpose: the
// emulator does not fail the way SQS does (a partial batch, a throttled entry, a request that is too long), and what the adapter must do with
// each answer is the point. `Successful` is the only proof of delivery; everything else is retried, or is a permanent failure of one event.
import {
  SendMessageBatchCommand,
  SendMessageCommand,
} from "@aws-sdk/client-sqs";
import { expect, test } from "bun:test";
import { BatchSender } from "../../src/modules/messaging/application/batch-sender";
import type { ClaimedEvent } from "../../src/modules/messaging/infrastructure/outbox-claim.repository";

type Command = SendMessageBatchCommand | SendMessageCommand;
const QUEUE = "http://queue/events.fifo";
const event = (
  id: string,
  payload: unknown = { eventId: id, walletVersion: 1 },
  aggregateId = "wallet-1",
): ClaimedEvent => ({
  id,
  aggregateId,
  seq: "1",
  eventType: "WalletBalanceChanged",
  payload,
  attempts: 0,
});
// A fake whose answers are written by the test, in order, and that remembers what it was asked.
function fake(
  ...answers: (unknown | Error | ((command: Command) => unknown))[]
) {
  const sent: Command[] = [];
  return {
    sent,
    client: {
      send: async (command: Command) => {
        sent.push(command);
        const answer = answers[Math.min(sent.length - 1, answers.length - 1)];
        const value =
          typeof answer === "function"
            ? (answer as (c: Command) => unknown)(command)
            : answer;
        if (value instanceof Error) throw value;
        return value;
      },
    } as never,
  };
}
const failure = (name: string, fault: "client" | "server") =>
  Object.assign(new Error(name), { name, $fault: fault });
const sender = (f: ReturnType<typeof fake>) => new BatchSender(f.client, QUEUE);
const entriesOf = (command: Command) =>
  (command as SendMessageBatchCommand).input.Entries!;

test("an entry that Successful names is delivered; one that Failed names, and one that neither names, are retried: absent is not published", async () => {
  const f = fake({
    Successful: [{ Id: "0" }],
    Failed: [{ Id: "1", SenderFault: false, Code: "InternalError" }],
  });
  const outcome = await sender(f).send([event("a"), event("b"), event("c")]);
  expect(outcome).toEqual({
    successful: ["a"],
    retry: ["b", "c"],
    permanent: [],
  });
});

test("a failed entry that is the sender's fault is permanent, with its code; a throttled one is not: it is retried", async () => {
  const f = fake({
    Successful: [{ Id: "0" }],
    Failed: [
      { Id: "1", SenderFault: true, Code: "InvalidParameterValue" },
      { Id: "2", SenderFault: true, Code: "RequestThrottled" },
      { Id: "3", SenderFault: true, Code: "ThrottlingException" },
      { Id: "4", SenderFault: true, Code: "ServiceUnavailable" },
    ],
  });
  const outcome = await sender(f).send([
    event("a"),
    event("b"),
    event("c"),
    event("d"),
    event("e"),
  ]);
  expect(outcome).toEqual({
    successful: ["a"],
    retry: ["c", "d", "e"],
    permanent: [{ id: "b", code: "InvalidParameterValue" }],
  });
});

test("a call that throws (a timeout, a refused connection, a 5xx) puts every event of it in retry", async () => {
  for (const error of [
    failure("TimeoutError", "client"),
    new Error("connect ECONNREFUSED"),
    failure("ServiceUnavailable", "server"),
    failure("InternalError", "server"),
  ]) {
    const outcome = await sender(fake(error)).send([event("a"), event("b")]);
    expect(outcome).toEqual({
      successful: [],
      retry: ["a", "b"],
      permanent: [],
    });
  }
});

test("the entries carry the aggregate as group, the id of the event as deduplication id, and the stored envelope as the body", async () => {
  const f = fake({ Successful: [{ Id: "0" }, { Id: "1" }] });
  const payload = {
    eventId: "a",
    eventType: "WalletBalanceChanged",
    data: { walletVersion: 7 },
  };
  await sender(f).send([event("a", payload), event("b")]);
  expect(f.sent).toHaveLength(1);
  const [command] = f.sent as SendMessageBatchCommand[];
  expect(command).toBeInstanceOf(SendMessageBatchCommand);
  expect(command!.input.QueueUrl).toBe(QUEUE);
  expect(
    entriesOf(command!).map((e) => [
      e.Id,
      e.MessageGroupId,
      e.MessageDeduplicationId,
    ]),
  ).toEqual([
    ["0", "wallet-1", "a"],
    ["1", "wallet-1", "b"],
  ]);
  expect(JSON.parse(entriesOf(command!)[0]!.MessageBody!)).toEqual(payload);
});

test("an event above 262144 bytes is permanent and never goes in a call; the others of the call are still sent, in one", async () => {
  const f = fake({ Successful: [{ Id: "0" }, { Id: "1" }] });
  const big = event("big", { blob: "x".repeat(262_144) });
  const outcome = await sender(f).send([event("a"), big, event("b")]);
  expect(outcome).toEqual({
    successful: ["a", "b"],
    retry: [],
    permanent: [{ id: "big", code: "EVENT_TOO_LARGE" }],
  });
  expect(f.sent).toHaveLength(1);
  expect(entriesOf(f.sent[0]!).map((e) => e.MessageDeduplicationId)).toEqual([
    "a",
    "b",
  ]);
});

test("the size is in bytes, not in characters: a body of multi-byte characters under 262144 characters can still be too large", async () => {
  const f = fake({ Successful: [{ Id: "0" }] });
  const outcome = await sender(f).send([
    event("wide", { text: "é".repeat(140_000) }),
    event("a"),
  ]); // 280,000 bytes
  expect(outcome.permanent).toEqual([{ id: "wide", code: "EVENT_TOO_LARGE" }]);
});

test("with nothing left to send after the oversized ones, no call is made at all", async () => {
  const f = fake(new Error("must not be called"));
  const outcome = await sender(f).send([
    event("big", { blob: "x".repeat(262_144) }),
  ]);
  expect([outcome.permanent.length, f.sent.length]).toEqual([1, 0]);
});

test("a request the sender got wrong (too long, a bad parameter) is resent one by one, and the offender alone is permanent", async () => {
  const f = fake(
    failure("AWS.SimpleQueueService.BatchRequestTooLong", "client"), // the batch
    { MessageId: "m1" }, // a
    failure("InvalidMessageContents", "client"), // b: the offender
    { MessageId: "m3" }, // c
  );
  const outcome = await sender(f).send([event("a"), event("b"), event("c")]);
  expect(outcome).toEqual({
    successful: ["a", "c"],
    retry: [],
    permanent: [{ id: "b", code: "InvalidMessageContents" }],
  });
  expect(f.sent.map((c) => c.constructor.name)).toEqual([
    "SendMessageBatchCommand",
    "SendMessageCommand",
    "SendMessageCommand",
    "SendMessageCommand",
  ]);
  const single = f.sent[1] as SendMessageCommand;
  expect([
    single.input.MessageGroupId,
    single.input.MessageDeduplicationId,
    single.input.QueueUrl,
  ]).toEqual(["wallet-1", "a", QUEUE]);
});

test("one by one, a transient failure stops the sending: the rest is retried, in order, and not sent past it", async () => {
  const f = fake(
    failure("BatchRequestTooLong", "client"),
    { MessageId: "m1" },
    new Error("connect ECONNRESET"),
  );
  const outcome = await sender(f).send([event("a"), event("b"), event("c")]);
  expect(outcome).toEqual({
    successful: ["a"],
    retry: ["b", "c"],
    permanent: [],
  });
  expect(f.sent).toHaveLength(3); // the batch, a and b; c was not sent
});

test("a throttled request is not the sender's fault: the whole call is retried and nothing is sent one by one", async () => {
  const f = fake(failure("ThrottlingException", "client"));
  const outcome = await sender(f).send([event("a"), event("b")]);
  expect(outcome).toEqual({ successful: [], retry: ["a", "b"], permanent: [] });
  expect(f.sent).toHaveLength(1);
});

test("one call carries the events of several wallets, each entry in the group of its own wallet and in the order it was given", async () => {
  const f = fake({
    Successful: [{ Id: "0" }, { Id: "1" }, { Id: "2" }, { Id: "3" }],
  });
  const outcome = await sender(f).send([
    event("a1", undefined, "wallet-a"),
    event("a2", undefined, "wallet-a"),
    event("b1", undefined, "wallet-b"),
    event("c1", undefined, "wallet-c"),
  ]);
  expect(outcome).toEqual({
    successful: ["a1", "a2", "b1", "c1"],
    retry: [],
    permanent: [],
  });
  expect(f.sent).toHaveLength(1);
  expect(
    entriesOf(f.sent[0]!).map((e) => [
      e.MessageGroupId,
      e.MessageDeduplicationId,
    ]),
  ).toEqual([
    ["wallet-a", "a1"],
    ["wallet-a", "a2"],
    ["wallet-b", "b1"],
    ["wallet-c", "c1"],
  ]);
});

test("one by one, a transient failure holds back the rest of its own wallet and nothing of another", async () => {
  // the batch is refused for what it says, so each event goes alone: a1 is taken, a2 times out, a3 must wait behind it, and wallet b goes on
  const f = fake(
    failure("BatchRequestTooLong", "client"),
    {},
    failure("TimeoutError", "client"),
    {},
    {},
  );
  const outcome = await sender(f).send([
    event("a1", undefined, "wallet-a"),
    event("a2", undefined, "wallet-a"),
    event("a3", undefined, "wallet-a"),
    event("b1", undefined, "wallet-b"),
    event("b2", undefined, "wallet-b"),
  ]);
  expect(outcome).toEqual({
    successful: ["a1", "b1", "b2"],
    retry: ["a2", "a3"],
    permanent: [],
  });
  expect(
    f.sent
      .slice(1)
      .map((c) => (c as SendMessageCommand).input.MessageDeduplicationId),
  ).toEqual(["a1", "a2", "b1", "b2"]); // a3 was never sent
});
