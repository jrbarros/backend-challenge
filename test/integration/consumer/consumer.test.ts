// The consumer of the commands queue, in this process against a real Postgres and the real queues of LocalStack (plan 5, task 4): groups in
// parallel, a group in order, ack only after the commit, the four ways a message can end, and a receive that fails does not spin.
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, expect } from 'bun:test';
import { type CreatedApp, createApp } from '../../../src/bootstrap/create-app';
import { loadConfig } from '../../../src/config/config';
import { Money } from '../../../src/shared/domain/money';
import { appUrl } from '../../support/app-role';
import { type SubmitBody, range, uuid, wagerBody, wagerMessage } from '../../support/builders';
import { needs } from '../../support/caps';
import { TEST_SQS_PORT } from '../../support/compose-wait';
import { entries } from '../../support/db-queries';
import { pollUntil } from '../../support/poll';
import { holdRowLock } from '../../support/sql';
import { createQueues, queueDepth, type QueueSet, sendWagerMessage, waitForEmptyQueue } from '../../support/sqs-harness';
import { FAST_TIMINGS } from '../../concurrency/_setup';
import { useSchemaDb } from '../schema/_db';

const schema = useSchemaDb();
const apps: CreatedApp[] = [];
afterAll(async () => {
  await Promise.all(apps.map((app) => app.close().catch(() => undefined))); // each waits for its long polls to end: together, not one after the other
}, 20_000);

const sqs = new SQSClient({ region: 'us-east-1', endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });

// One instance with the consumer role and nothing else, on queues of its own.
async function boot(env: Record<string, string> = {}) {
  const s = await schema();
  const queues = await createQueues(`c-${uuid().slice(-12)}`);
  const config = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', INSTANCE_ID: 'consumer-test', APP_ROLES: 'consumer', DATABASE_URL: appUrl(s.url),
    AWS_ENDPOINT_URL: `http://127.0.0.1:${TEST_SQS_PORT}`, AWS_REGION: 'us-east-1', SQS_COMMAND_QUEUE_URL: queues.commands, SQS_DLQ_URL: queues.dlq, SQS_EVENTS_QUEUE_URL: queues.events,
    ...FAST_TIMINGS, ...env,
  });
  const app = await createApp(config);
  apps.push(app);
  app.start();
  return { app, queues, owner: s.owner, url: s.url };
}
async function wallet(app: CreatedApp, balance = '1000.00') {
  const w = await app.services.createWallet.execute({ playerId: uuid(), initialBalance: Money.from({ amount: balance, currency: 'BRL' }) }, { correlationId: 'seed' });
  return { id: w.id, playerId: w.playerId };
}
const send = (queues: QueueSet, body: SubmitBody, o: { messageId?: string; key?: string } = {}) => sendWagerMessage(queues, wagerMessage(body, { messageId: o.messageId ?? `msg-${uuid()}`, key: o.key }));
const bet = (w: { id: string; playerId: string }, amount: string) => wagerBody({ wallet: w, kind: 'BET', amount });

// Takes what is in the dead letters, with the attributes the consumer sets, and removes it.
async function takeDeadLetters(queues: QueueSet, expected: number) {
  const taken: { body: string; errorCode?: string; originalMessageId?: string; groupId?: string }[] = [];
  await pollUntil(async () => {
    const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queues.dlq, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 30, MessageAttributeNames: ['All'], MessageSystemAttributeNames: ['All'] }));
    for (const m of Messages) {
      taken.push({ body: m.Body!, errorCode: m.MessageAttributes?.errorCode?.StringValue, originalMessageId: m.MessageAttributes?.originalMessageId?.StringValue, groupId: m.Attributes?.MessageGroupId });
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queues.dlq, ReceiptHandle: m.ReceiptHandle! }));
    }
    return taken.length >= expected;
  }, { timeoutMs: 20_000, intervalMs: 100, description: `${expected} dead letters` });
  return taken;
}
const inboxCount = async (owner: { query: (sql: string, params?: unknown[]) => Promise<any[]> }, messageId: string) => (await owner.query('select 1 from inbox_messages where message_id = $1', [messageId])).length;
const debits = async (owner: Awaited<ReturnType<typeof boot>>['owner'], walletId: string) => (await entries(owner, walletId, 'DEBIT')).map((e) => e.amount);

needs('consumer')('one command is applied, its message deleted, and the effect and the inbox row are there', async () => {
  const { app, queues, owner } = await boot();
  const w = await wallet(app);
  const messageId = `msg-${uuid()}`;
  await send(queues, bet(w, '25.00'), { messageId });
  await waitForEmptyQueue(queues.commands);
  expect(await debits(owner, w.id)).toEqual(['25.00']);
  expect(await inboxCount(owner, messageId)).toBe(1);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
});

needs('consumer')('fifty commands for five wallets are all applied, and the ledger of each wallet is in the order the commands were sent', async () => {
  const { app, queues, owner } = await boot();
  const wallets = await Promise.all(range(5).map(() => wallet(app, '10000.00')));
  const sent = new Map(wallets.map((w) => [w.id, [] as string[]]));
  for (const i of range(10)) {
    for (const w of wallets) {
      const amount = `${i + 1}.${String(w.id.charCodeAt(5) % 90 + 10)}`; // distinct per position in the wallet's sequence
      sent.get(w.id)!.push(Number(amount).toFixed(2));
      await send(queues, bet(w, Number(amount).toFixed(2)));
    }
  }
  await waitForEmptyQueue(queues.commands, { timeoutMs: 60_000 });
  for (const w of wallets) expect(await debits(owner, w.id)).toEqual(sent.get(w.id)!);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
});

// I-5.6: a poison message goes to the dead letters and the rest of its group goes on in order; another wallet never waits for it
needs('consumer')('poison in group A: it ends in the DLQ with its code, the tail of A is applied after it in order, and group B is applied', async () => {
  const { app, queues, owner } = await boot();
  const [a, b] = [await wallet(app), await wallet(app)];
  const poison = { ...bet(a, '1.00'), money: { amount: '1.5', currency: 'BRL' } }; // an amount with one decimal: INVALID_MONEY, for ever
  const poisonId = `msg-poison-${uuid()}`;
  await send(queues, bet(a, '11.00'));
  await send(queues, poison as SubmitBody, { messageId: poisonId });
  await send(queues, bet(a, '12.00'));
  await send(queues, bet(a, '13.00'));
  for (const amount of ['21.00', '22.00', '23.00']) await send(queues, bet(b, amount));
  await waitForEmptyQueue(queues.commands, { timeoutMs: 30_000 });
  expect(await debits(owner, a.id)).toEqual(['11.00', '12.00', '13.00']);
  expect(await debits(owner, b.id)).toEqual(['21.00', '22.00', '23.00']);
  const [dead] = await takeDeadLetters(queues, 1);
  expect([dead!.errorCode, dead!.groupId, JSON.parse(dead!.body).messageId]).toEqual(['INVALID_MONEY', a.id, poisonId]);
  expect(dead!.originalMessageId).toEqual(expect.any(String));
});

needs('consumer')('a business rejection is acknowledged: a REJECTED row, no entry, and the dead letters stay empty', async () => {
  const { app, queues, owner } = await boot();
  const w = await wallet(app, '10.00');
  await send(queues, bet(w, '50.00'));
  await waitForEmptyQueue(queues.commands);
  const rows = await owner.query<{ status: string; failure_code: string }>('select status, failure_code from wager_transactions where wallet_id = $1 and kind = $2', [w.id, 'BET']);
  expect(rows).toEqual([{ status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' }]);
  expect(await debits(owner, w.id)).toEqual([]);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
});

needs('consumer')('a wallet that does not exist is a business answer: acknowledged, no inbox row, nothing in the dead letters', async () => {
  const { queues, owner } = await boot();
  const messageId = `msg-${uuid()}`;
  await send(queues, bet({ id: uuid(), playerId: uuid() }, '1.00'), { messageId });
  await waitForEmptyQueue(queues.commands);
  expect(await inboxCount(owner, messageId)).toBe(0);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
});

needs('consumer')('a message delivered twice is acknowledged both times and has one effect', async () => {
  const { app, queues, owner } = await boot();
  const w = await wallet(app);
  const body = bet(w, '25.00');
  const messageId = `msg-${uuid()}`;
  await send(queues, body, { messageId });
  await send(queues, body, { messageId }); // the queue's own deduplication does not apply: the harness gives each send its own id
  await waitForEmptyQueue(queues.commands);
  expect(await debits(owner, w.id)).toEqual(['25.00']);
  expect(await inboxCount(owner, messageId)).toBe(1);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
});

// I-3.5: the message is deleted after the commit, never before
needs('consumer')('with the wallet held the message waits in flight with nothing written, and is applied after the release', async () => {
  const { app, queues, owner, url } = await boot();
  const w = await wallet(app);
  const messageId = `msg-${uuid()}`;
  const hold = await holdRowLock(url, 'wallets', w.id);
  try {
    await send(queues, bet(w, '25.00'), { messageId });
    await pollUntil(async () => (await queueDepth(queues.commands)).inFlight === 1, { timeoutMs: 10_000, intervalMs: 50, description: 'the message to be received' });
    await Bun.sleep(700); // it is waiting for the lock, not finished
    expect([(await queueDepth(queues.commands)).inFlight, await inboxCount(owner, messageId), (await debits(owner, w.id)).length]).toEqual([1, 0, 0]);
  } finally {
    await hold.release();
  }
  await waitForEmptyQueue(queues.commands);
  expect([await debits(owner, w.id), await inboxCount(owner, messageId)]).toEqual([['25.00'], 1]);
});

needs('consumer')('a receive that fails waits with backoff and does not spin: a handful of attempts in a few seconds, and the instance stays up', async () => {
  const { app } = await boot({ AWS_ENDPOINT_URL: 'http://127.0.0.1:1', CONSUMER_CONCURRENCY: '1' }); // nothing listens on port 1; one loop, so the count is the loop's
  await Bun.sleep(3_000);
  const text = await app.services.metrics.render();
  const errors = Number(/^consumer_receive_errors_total (\d+)$/m.exec(text)?.[1]);
  expect(errors).toBeGreaterThanOrEqual(2); // it did try again
  expect(errors).toBeLessThanOrEqual(8); // 0.2, 0.4, 0.8, 1.6 seconds apart: five or so in three seconds, not hundreds
  expect((await app.services.health.ready()).body.checks.postgres).toBe('up'); // alive, and still answering
});
