// X-8: sentinels for the emulator every other spec stands on (TEST-DESIGN section 7). They need no capability and run now: if a new image
// changes how FIFO groups block or how long a MessageGroupId may be, this fails and says so before the other specs are blamed.
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { beforeAll, expect, test } from "bun:test";
import { uuid } from "../support/builders";
import { TEST_SQS_PORT, waitForSqs } from "../support/compose-wait";

const sqs = new SQSClient({
  region: "us-east-1",
  endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
beforeAll(() => waitForSqs());

const newQueue = async () =>
  (
    await sqs.send(
      new CreateQueueCommand({
        QueueName: `x8-${uuid().slice(-12)}.fifo`,
        Attributes: { FifoQueue: "true" },
      }),
    )
  ).QueueUrl!;
const send = (url: string, body: string, group: string) =>
  sqs.send(
    new SendMessageCommand({
      QueueUrl: url,
      MessageBody: body,
      MessageGroupId: group,
      MessageDeduplicationId: uuid(),
    }),
  );
const receive = async (url: string) =>
  (
    await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 30,
      }),
    )
  ).Messages ?? [];
const bodies = (messages: { Body?: string }[]) => messages.map((m) => m.Body);

test("emulator semantics match the pinned image: one receive returns the waiting messages of a group together, in order", async () => {
  const url = await newQueue();
  for (const body of ["m1", "m2", "m3"]) await send(url, body, "G");
  expect(bodies(await receive(url))).toEqual(["m1", "m2", "m3"]);
});

test("emulator semantics match the pinned image: a group with messages in flight is blocked, other groups are not, and deleting them unblocks it", async () => {
  const url = await newQueue();
  await send(url, "m1", "G");
  await send(url, "m2", "G");
  const inFlight = await receive(url);
  expect(bodies(inFlight)).toEqual(["m1", "m2"]);

  await send(url, "m3", "G");
  expect(await receive(url)).toEqual([]); // m3 waits behind the two in flight
  await send(url, "h1", "H");
  expect(bodies(await receive(url))).toEqual(["h1"]); // another group goes on

  await sqs.send(
    new DeleteMessageCommand({
      QueueUrl: url,
      ReceiptHandle: inFlight[0]!.ReceiptHandle!,
    }),
  );
  expect(await receive(url)).toEqual([]); // m2 is still in flight: the group stays blocked until all of it is gone
  await sqs.send(
    new DeleteMessageCommand({
      QueueUrl: url,
      ReceiptHandle: inFlight[1]!.ReceiptHandle!,
    }),
  );
  expect(bodies(await receive(url))).toEqual(["m3"]);
});

test("emulator semantics match the pinned image: a MessageGroupId of 128 characters is accepted and one of 129 is refused", async () => {
  const url = await newQueue();
  await send(url, "ok", "x".repeat(128));
  const refused = await send(url, "too long", "x".repeat(129)).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(refused?.name).toBe("InvalidParameterValue");
});
