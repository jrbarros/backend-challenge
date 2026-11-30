// The SQS side of the tests: isolated FIFO queue sets on the LocalStack of the compose stack, and readers for the events the app publishes.
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { uuid, type WagerMessage } from "./builders";
import { TEST_SQS_PORT } from "./compose-wait";
import { pollUntil } from "./poll";

export interface QueueSet {
  commands: string;
  dlq: string;
  events: string;
}
// The envelope of section 11 as the outbox stores it.
export interface ReceivedEvent {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: any;
}

// The emulator of the compose test stack, unless the caller is somewhere it has another address (the load generator inside the Docker network).
const sqs = new SQSClient({
  region: "us-east-1",
  endpoint:
    process.env.TEST_SQS_ENDPOINT || `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
// LocalStack answers with its own host name in queue urls; the tests and the app talk to it by address.
const byAddress = (url: string) =>
  url.replace(/^(https?:\/\/)[^/]+/, `$1127.0.0.1:${TEST_SQS_PORT}`);

export async function createQueues(prefix: string): Promise<QueueSet> {
  const create = async (
    suffix: string,
    attributes: Record<string, string> = {},
  ) =>
    byAddress(
      (
        await sqs.send(
          new CreateQueueCommand({
            QueueName: `${prefix}-${suffix}.fifo`,
            Attributes: { FifoQueue: "true", ...attributes },
          }),
        )
      ).QueueUrl!,
    );
  const dlq = await create("dlq");
  const events = await create("events");
  // the queue may not be visible to GetQueueAttributes right after it was created
  const dlqArn = await pollUntil(
    async () =>
      (
        await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl: dlq,
            AttributeNames: ["QueueArn"],
          }),
        )
      ).Attributes?.QueueArn,
    {
      timeoutMs: 10_000,
      intervalMs: 100,
      description: `the dlq of ${prefix} to exist`,
    },
  );
  const commands = await create("commands", {
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: dlqArn,
      maxReceiveCount: 50,
    }),
  });
  return { commands, dlq, events };
}

// The emulator keeps every queue and every message in memory, and nothing reads the events of a load run: what the suites left behind over a day
// of runs (eight gigabytes) made the emulator slow enough to turn a measurement upside down. A suite takes its queues with it.
export async function deleteQueues(q: QueueSet): Promise<void> {
  for (const url of [q.commands, q.events, q.dlq])
    await sqs.send(new DeleteQueueCommand({ QueueUrl: url })); // the dlq last: the commands queue names it
}

// Group id = walletId, as the provider's ordering needs; a random dedup id unless given, so one body can be sent many times.
export async function sendWagerMessage(
  q: QueueSet,
  msg: WagerMessage,
  opts: { dedupId?: string } = {},
): Promise<void> {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: q.commands,
      MessageBody: JSON.stringify(msg),
      MessageGroupId: msg.data.walletId,
      MessageDeduplicationId: opts.dedupId ?? uuid(),
    }),
  );
}

export async function queueDepth(
  url: string,
): Promise<{ visible: number; inFlight: number; delayed: number }> {
  const { Attributes: a = {} } = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: [
        "ApproximateNumberOfMessages",
        "ApproximateNumberOfMessagesNotVisible",
        "ApproximateNumberOfMessagesDelayed",
      ],
    }),
  );
  return {
    visible: Number(a.ApproximateNumberOfMessages),
    inFlight: Number(a.ApproximateNumberOfMessagesNotVisible),
    delayed: Number(a.ApproximateNumberOfMessagesDelayed),
  };
}

// One long poll of up to a second; what it gets is deleted, so a drained queue is an empty queue.
async function receiveAndDelete(url: string): Promise<ReceivedEvent[]> {
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: url,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      VisibilityTimeout: 60,
    }),
  );
  if (Messages.length)
    await sqs.send(
      new DeleteMessageBatchCommand({
        QueueUrl: url,
        Entries: Messages.map((m, i) => ({
          Id: String(i),
          ReceiptHandle: m.ReceiptHandle!,
        })),
      }),
    );
  return Messages.map((m) => JSON.parse(m.Body!) as ReceivedEvent);
}

// Receives until the queue stays empty for idleMs; the events come back in receive order.
export async function drainEvents(
  url: string,
  opts: { idleMs?: number } = {},
): Promise<ReceivedEvent[]> {
  const idleMs = opts.idleMs ?? 1_000;
  const events: ReceivedEvent[] = [];
  let lastSeen = Date.now();
  while (Date.now() - lastSeen < idleMs) {
    const batch = await receiveAndDelete(url);
    if (batch.length) lastSeen = Date.now();
    events.push(...batch);
  }
  return events;
}

// Receives until every expected eventId was seen; duplicates are kept, in receive order.
export async function pollForAllEvents(
  url: string,
  expectedEventIds: string[],
  opts: { timeoutMs?: number } = {},
): Promise<ReceivedEvent[]> {
  const missing = new Set(expectedEventIds);
  const events: ReceivedEvent[] = [];
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (missing.size && Date.now() < deadline) {
    for (const event of await receiveAndDelete(url)) {
      events.push(event);
      missing.delete(event.eventId);
    }
  }
  if (missing.size)
    throw new Error(
      `timed out waiting for ${missing.size} of ${expectedEventIds.length} events; missing: ${[...missing].slice(0, 5).join(", ")}`,
    );
  return events;
}

// Waits until nothing is visible, in flight or delayed; on timeout it says what is left.
export async function waitForEmptyQueue(
  url: string,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  let depth = await queueDepth(url);
  const empty = (d: typeof depth) => d.visible + d.inFlight + d.delayed === 0;
  try {
    await pollUntil(async () => empty((depth = await queueDepth(url))), {
      timeoutMs: opts.timeoutMs ?? 30_000,
      intervalMs: 100,
      description: "the queue to be empty",
    });
  } catch {
    throw new Error(
      `${url} still has messages: visible ${depth.visible}, in flight ${depth.inFlight}, delayed ${depth.delayed}`,
    );
  }
}

export function firstDeliveries(events: ReceivedEvent[]): ReceivedEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    if (seen.has(e.eventId)) return false;
    seen.add(e.eventId);
    return true;
  });
}
