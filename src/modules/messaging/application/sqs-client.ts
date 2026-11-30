import { SQSClient } from "@aws-sdk/client-sqs";
import type { Config } from "../../../config/config";

// A time limit that is enforced. `requestTimeout` alone only makes this SDK write a warning when the time has passed, and go on waiting: it has
// to be told to throw. Without it, a request that never comes back (a connection that died without a word, a queue that lost an answer) holds
// whoever made it for ever: the load test found the publishers of three instances stopped that way, one after the other, and their outbox
// growing with nobody sending it. The connection has its own limit, never above five seconds.
const bounded = (ms: number) => ({
  requestHandler: {
    requestTimeout: ms,
    connectionTimeout: Math.min(ms, 5_000),
    throwOnRequestTimeout: true,
  },
});

// The three clients of the queues, each with the limit of what it does. The consumer: its long poll and ten seconds more (a receive that is cut
// short can hide the messages it was being given until their visibility ends, so it is cut only when it is clearly not coming back). Health:
// the one that answers "is the queue there?", one attempt and one second. The publisher: one attempt of its own (the outbox is the retry) and
// the limit it is given, so a queue that hangs cannot hold a lease.
// An endpoint in the configuration means an emulator, and an emulator takes any credentials: without keys in the environment it is given fixed
// ones, so the process starts the same way against LocalStack with nothing exported. Against AWS the default chain is used.
export function createSqsClient(
  config: Config,
  o: { health?: boolean; requestTimeoutMs?: number; maxAttempts?: number } = {},
): SQSClient {
  const emulator =
    config.aws.endpoint !== undefined &&
    process.env.AWS_ACCESS_KEY_ID === undefined;
  const limitMs = o.health
    ? 1_000
    : (o.requestTimeoutMs ?? config.timings.sqsLongPollS * 1_000 + 10_000);
  return new SQSClient({
    region: config.aws.region,
    endpoint: config.aws.endpoint,
    ...(emulator
      ? { credentials: { accessKeyId: "test", secretAccessKey: "test" } }
      : {}),
    ...(o.health ? { maxAttempts: 1 } : {}),
    ...(o.maxAttempts === undefined ? {} : { maxAttempts: o.maxAttempts }),
    ...bounded(limitMs),
  });
}
