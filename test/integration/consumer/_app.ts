// Why the tests that use this file are `*.inproc.ts` and not `*.test.ts`: they run apps with the consumer role INSIDE the test process, and after a
// few of them have been stopped there, `fetch` and `node:http` of the whole process stop reusing connections: every later request opens a
// connection of its own. Measured as the TIME_WAIT sockets left by 100 requests to a local server: +0 before, +100 after 8 apps of 10 loops or
// 2 apps of 40 are stopped; fewer and shorter loops (3 x 10, 12 x 2, 8 x 1) were clean in isolation, and even with two loops the effect came back
// in the longer files (a peak of 11,000 sockets). It is not the abort signals of the receive, nor the sockets of the SQS clients (destroyed), nor
// the Nest apps, nor the order or the parallelism of the stops. The cause is inside Bun and was not found. What it does to a suite: the tests that
// come after and send thousands of requests in a few seconds (the load tests) use up the 16,384 local ports and fail with FailedToOpenSocket.
// So a bare `bun test` does not look for *.inproc.ts, and `bun run test` runs them in a second process, after the others (`bun run test:inproc`).
//
// What the consumer tests stand on: an instance with the consumer role (and nothing else) started in this process through createApp, on queues of
// its own in LocalStack and on the schema database of the file, optionally with a TCP proxy in front of Postgres to cut or freeze it.
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { afterAll } from "bun:test";
import { type CreatedApp, createApp } from "../../../src/bootstrap/create-app";
import { loadConfig } from "../../../src/config/config";
import { Money } from "../../../src/shared/domain/money";
import { appUrl } from "../../support/app-role";
import {
  type SubmitBody,
  uuid,
  wagerBody,
  wagerMessage,
} from "../../support/builders";
import { TEST_SQS_PORT } from "../../support/compose-wait";
import { entries } from "../../support/db-queries";
import { pollUntil } from "../../support/poll";
import type { SqlClient } from "../../support/sql";
import {
  createQueues,
  type QueueSet,
  sendWagerMessage,
} from "../../support/sqs-harness";
import { startTcpProxy, type TcpProxy } from "../../support/tcp-proxy";
import { FAST_TIMINGS } from "../../concurrency/_setup";
import { useSchemaDb } from "../schema/_db";

export const sqs = new SQSClient({
  region: "us-east-1",
  endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});

export interface Booted {
  app: CreatedApp;
  queues: QueueSet;
  owner: SqlClient;
  url: string; // the owner's URL
  proxy?: TcpProxy; // in front of Postgres, when asked for
}

export function useConsumer(): (
  env?: Record<string, string>,
  o?: { proxy?: boolean; queues?: QueueSet; start?: boolean },
) => Promise<Booted> {
  const schema = useSchemaDb();
  const apps: CreatedApp[] = [];
  const proxies: TcpProxy[] = [];
  afterAll(async () => {
    await Promise.all(apps.map((app) => app.close().catch(() => undefined))); // each waits for its long polls: together, not one after the other
    await Promise.all(
      proxies.map((proxy) => proxy.close().catch(() => undefined)),
    );
  }, 30_000);
  return async (env = {}, o = {}) => {
    const s = await schema();
    const queues = o.queues ?? (await createQueues(`c-${uuid().slice(-12)}`)); // another instance may be started on the queues of one that exists
    let databaseUrl = appUrl(s.url);
    let proxy: TcpProxy | undefined;
    if (o.proxy) {
      const target = new URL(s.url);
      proxy = await startTcpProxy({
        host: target.hostname,
        port: Number(target.port),
      });
      proxies.push(proxy);
      const through = new URL(databaseUrl);
      through.port = String(proxy.port);
      databaseUrl = through.toString();
    }
    const config = loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      INSTANCE_ID: "consumer-test",
      APP_ROLES: "consumer",
      DATABASE_URL: databaseUrl,
      AWS_ENDPOINT_URL: `http://127.0.0.1:${TEST_SQS_PORT}`,
      AWS_REGION: "us-east-1",
      SQS_COMMAND_QUEUE_URL: queues.commands,
      SQS_DLQ_URL: queues.dlq,
      SQS_EVENTS_QUEUE_URL: queues.events,
      // two receive loops, not the ten of production: enough for several wallets in parallel, and fewer long polls in this process (see above)
      CONSUMER_CONCURRENCY: "2",
      ...FAST_TIMINGS,
      ...env,
    });
    const app = await createApp(config);
    apps.push(app);
    if (o.start !== false) app.start();
    return { app, queues, owner: s.owner, url: s.url, proxy };
  };
}

export async function wallet(app: CreatedApp, balance = "1000.00") {
  const w = await app.services.createWallet.execute(
    {
      playerId: uuid(),
      initialBalance: Money.from({ amount: balance, currency: "BRL" }),
    },
    { correlationId: "seed" },
  );
  return { id: w.id, playerId: w.playerId };
}
export const send = (
  queues: QueueSet,
  body: SubmitBody,
  o: { messageId?: string; key?: string } = {},
) =>
  sendWagerMessage(
    queues,
    wagerMessage(body, {
      messageId: o.messageId ?? `msg-${uuid()}`,
      key: o.key,
    }),
  );
export const bet = (w: { id: string; playerId: string }, amount: string) =>
  wagerBody({ wallet: w, kind: "BET", amount });
export const debits = async (owner: SqlClient, walletId: string) =>
  (await entries(owner, walletId, "DEBIT")).map((e) => e.amount);
export const inboxCount = async (owner: SqlClient, messageId: string) =>
  (
    await owner.query("select 1 from inbox_messages where message_id = $1", [
      messageId,
    ])
  ).length;
export const failuresOf = async (owner: SqlClient, messageId: string) =>
  (
    await owner.query<{ failures: number }>(
      "select failures from message_failures where message_id = $1",
      [messageId],
    )
  )[0]?.failures;

// Takes what is in the dead letters, with the attributes the consumer sets, and removes it.
export async function takeDeadLetters(queues: QueueSet, expected: number) {
  const taken: {
    body: string;
    errorCode?: string;
    originalMessageId?: string;
    receiveCount?: string;
    groupId?: string;
  }[] = [];
  await pollUntil(
    async () => {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queues.dlq,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
          VisibilityTimeout: 30,
          MessageAttributeNames: ["All"],
          MessageSystemAttributeNames: ["All"],
        }),
      );
      for (const m of Messages) {
        taken.push({
          body: m.Body!,
          errorCode: m.MessageAttributes?.errorCode?.StringValue,
          originalMessageId:
            m.MessageAttributes?.originalMessageId?.StringValue,
          receiveCount: m.MessageAttributes?.receiveCount?.StringValue,
          groupId: m.Attributes?.MessageGroupId,
        });
        await sqs.send(
          new DeleteMessageCommand({
            QueueUrl: queues.dlq,
            ReceiptHandle: m.ReceiptHandle!,
          }),
        );
      }
      return taken.length >= expected;
    },
    {
      timeoutMs: 30_000,
      intervalMs: 100,
      description: `${expected} dead letters`,
    },
  );
  return taken;
}
export const metricValue = async (app: CreatedApp, line: RegExp) =>
  Number(line.exec(await app.services.metrics.render())?.[1] ?? 0);
