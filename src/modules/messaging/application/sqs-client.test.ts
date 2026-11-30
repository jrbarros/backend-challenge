// A request to the queue that never comes back must end, in the time the client was given. This SDK only writes a warning when its
// `requestTimeout` passes, unless it is told to throw: without that, a request on a connection that died without a word held a publisher for
// ever (the load test found the publishers of three instances stopped that way, one after the other).
import {
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
} from "@aws-sdk/client-sqs";
import { afterAll, expect, test } from "bun:test";
import { loadConfig } from "../../../config/config";
import { createSqsClient } from "./sqs-client";

// A server that takes the connection and the request and never answers: what a queue that hangs looks like from here.
const silent = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {} },
});
afterAll(() => silent.stop(true));
const QUEUE = `http://127.0.0.1:${silent.port}/000000000000/q.fifo`;
const config = (env: Record<string, string> = {}) =>
  loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://u@h/d",
    APP_ROLES: "http",
    AWS_ENDPOINT_URL: `http://127.0.0.1:${silent.port}`,
    AWS_REGION: "us-east-1",
    ...env,
  });

async function ended(
  send: () => Promise<unknown>,
  withinMs: number,
): Promise<{ how: string; ms: number }> {
  const started = performance.now();
  const how = await Promise.race([
    send().then(
      () => "answered",
      (error: Error) => error.name,
    ),
    Bun.sleep(withinMs).then(() => "still waiting"),
  ]);
  return { how, ms: Math.round(performance.now() - started) };
}

test("the publisher's client gives up on a request that never answers, in the time it was given, with an error", async () => {
  const client = createSqsClient(config(), {
    requestTimeoutMs: 300,
    maxAttempts: 1,
  });
  try {
    const outcome = await ended(
      () =>
        client.send(
          new SendMessageBatchCommand({
            QueueUrl: QUEUE,
            Entries: [
              {
                Id: "0",
                MessageBody: "{}",
                MessageGroupId: "g",
                MessageDeduplicationId: "d",
              },
            ],
          }),
        ),
      3_000,
    );
    expect(outcome.how).toBe("TimeoutError");
    expect(outcome.ms).toBeLessThan(1_500);
  } finally {
    client.destroy();
  }
});

test("the readiness probe gives up within its second", async () => {
  const client = createSqsClient(config(), { health: true });
  try {
    const outcome = await ended(
      () =>
        client.send(
          new GetQueueAttributesCommand({
            QueueUrl: QUEUE,
            AttributeNames: ["QueueArn"],
          }),
        ),
      4_000,
    );
    expect(outcome.how).toBe("TimeoutError");
    expect(outcome.ms).toBeLessThan(2_500);
  } finally {
    client.destroy();
  }
});

test("an attempt of the consumer's client gives up on a receive that never answers, ten seconds after its long poll should have ended", async () => {
  // one attempt here, to see the limit of an attempt: the consumer keeps the retries of the SDK, which are that many attempts of this length
  const client = createSqsClient(config({ SQS_LONG_POLL_S: "1" }), {
    maxAttempts: 1,
  }); // 1 s of long poll: the limit is 11 s
  try {
    const outcome = await ended(
      () =>
        client.send(
          new ReceiveMessageCommand({ QueueUrl: QUEUE, WaitTimeSeconds: 1 }),
        ),
      20_000,
    );
    expect(outcome.how).toBe("TimeoutError");
    expect(outcome.ms).toBeGreaterThan(9_000); // not before the long poll and its margin: a receive that is cut short can hide what it was given
    expect(outcome.ms).toBeLessThan(14_000);
  } finally {
    client.destroy();
  }
}, 30_000);
