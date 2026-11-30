// A *.inproc.ts file: it runs apps with the consumer role in the test process, so `bun run test:inproc` runs it, in a process of its own (see _app.ts).
// How a message that failed ends (plan 5, task 5): the failures are real ones, made with objects of the database and of the network, never with a
// switch in the code. An unknown failure is counted and, at the limit, dead-lettered without a FAILED row; what the world did (a lock held, a
// database that went away, a handler that hung) is never counted against the message; the dead letters are written before the origin is deleted.
import { expect } from "bun:test";
import { parseSubmit } from "../../../src/modules/wagering/http/wagering.schemas";
import { TEST_SQS_PORT } from "../../support/compose-wait";
import { type SubmitBody, uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { holdRowLock, type SqlClient } from "../../support/sql";
import { queueDepth, waitForEmptyQueue } from "../../support/sqs-harness";
import {
  bet,
  debits,
  failuresOf,
  inboxCount,
  metricValue,
  send,
  takeDeadLetters,
  useConsumer,
  wallet,
} from "./_app";

const boot = useConsumer();
const RETRIES = /^retries_total (\d+)$/m;

// A trigger that makes every insert of an event of one wallet fail with a SQLSTATE nobody classified (ZZ999): an unknown failure, from the database.
const trigger = (walletId: string) =>
  `trg_fail_${walletId.replaceAll("-", "")}`;
async function breakOutbox(owner: SqlClient, walletId: string) {
  await owner.query(
    `create or replace function test_fail_outbox() returns trigger language plpgsql as $$ begin raise exception 'injected' using errcode = 'ZZ999'; end $$`,
  );
  await owner.query(
    `create trigger ${trigger(walletId)} before insert on outbox_messages for each row when (new.aggregate_id = '${walletId}') execute function test_fail_outbox()`,
  );
}
const fixOutbox = (owner: SqlClient, walletId: string) =>
  owner.query(`drop trigger if exists ${trigger(walletId)} on outbox_messages`);
const stillThere = async (url: string) => {
  const d = await queueDepth(url);
  return d.visible + d.inFlight + d.delayed;
};
const keyOf = (body: SubmitBody) =>
  `${body.providerId}:${body.externalTransactionId}`;

needs("consumer")(
  "I-5.1: an unknown failure is counted and given back with a backoff; once its cause is gone the message is applied, its count is cleared and the dead letters are empty",
  async () => {
    const { app, queues, owner } = await boot();
    const w = await wallet(app);
    await breakOutbox(owner, w.id);
    const messageId = `msg-${uuid()}`;
    await send(queues, bet(w, "25.00"), { messageId });
    await pollUntil(async () => (await failuresOf(owner, messageId)) === 1, {
      timeoutMs: 15_000,
      intervalMs: 50,
      description: "the first failure to be counted",
    });
    expect(await metricValue(app, RETRIES)).toBeGreaterThanOrEqual(1);
    expect([
      await debits(owner, w.id),
      await inboxCount(owner, messageId),
    ]).toEqual([[], 0]); // the transaction rolled back whole
    await fixOutbox(owner, w.id);
    await waitForEmptyQueue(queues.commands, { timeoutMs: 20_000 }); // it comes back after the backoff of two seconds
    expect<unknown[]>([
      await debits(owner, w.id),
      await failuresOf(owner, messageId),
      (await queueDepth(queues.dlq)).visible,
    ]).toEqual([["25.00"], undefined, 0]);
  },
);

needs("consumer")(
  "I-5.3: at the limit of failures the message goes to the dead letters as TRANSIENT_EXHAUSTED, with no FAILED row, and its key is not pinned",
  async () => {
    const { app, queues, owner } = await boot({ MESSAGE_MAX_FAILURES: "3" });
    const w = await wallet(app);
    await breakOutbox(owner, w.id);
    const body = bet(w, "25.00");
    const messageId = `msg-${uuid()}`;
    await send(queues, body, { messageId });
    const [dead] = await takeDeadLetters(queues, 1); // two seconds, four seconds, and the third failure
    expect([
      dead!.errorCode,
      JSON.parse(dead!.body).messageId,
      dead!.groupId,
      dead!.originalMessageId,
    ]).toEqual(["TRANSIENT_EXHAUSTED", messageId, w.id, expect.any(String)]);
    await waitForEmptyQueue(queues.commands);
    expect(
      await owner.query(
        `select 1 from wager_transactions where wallet_id = $1 and status = 'FAILED'`,
        [w.id],
      ),
    ).toEqual([]);
    expect(await failuresOf(owner, messageId)).toBeUndefined(); // its row is deleted with it
    await fixOutbox(owner, w.id);
    const again = await app.services.processWager.execute(
      parseSubmit(body, keyOf(body)),
      { correlationId: "c", source: { type: "HTTP" } },
    ); // the key was never pinned
    expect([again.status, again.balance?.amount]).toEqual([
      "PROCESSED",
      "975.00",
    ]);
  },
);

needs("consumer")(
  "I-5.2: a permanent error goes to the dead letters with its code and the id of the source, and the origin is deleted only after",
  async () => {
    const { app, queues, owner } = await boot();
    const w = await wallet(app);
    const first = bet(w, "10.00");
    await app.services.processWager.execute(parseSubmit(first, keyOf(first)), {
      correlationId: "c",
      source: { type: "HTTP" },
    });
    await send(queues, {
      ...first,
      money: { amount: "20.00", currency: "BRL" },
    }); // the same key and external id, another amount
    const [dead] = await takeDeadLetters(queues, 1);
    expect([
      dead!.errorCode,
      dead!.groupId,
      dead!.receiveCount,
      dead!.originalMessageId,
    ]).toEqual(["IDEMPOTENCY_CONFLICT", w.id, "1", expect.any(String)]);
    await waitForEmptyQueue(queues.commands);
    expect(await debits(owner, w.id)).toEqual(["10.00"]);
    expect(
      await metricValue(
        app,
        /^dlq_messages_total\{reason="IDEMPOTENCY_CONFLICT"\} (\d+)$/m,
      ),
    ).toBe(1);
  },
);

needs("consumer")(
  "I-5.4: contention is retried with a backoff and never counted, and the message is applied after the release",
  async () => {
    const { app, queues, owner, url } = await boot({ LOCK_TIMEOUT_MS: "300" });
    const w = await wallet(app);
    const messageId = `msg-${uuid()}`;
    const hold = await holdRowLock(url, "wallets", w.id);
    try {
      await send(queues, bet(w, "25.00"), { messageId });
      await pollUntil(async () => (await metricValue(app, RETRIES)) >= 1, {
        timeoutMs: 15_000,
        intervalMs: 50,
        description: "the lock timeout and the message given back",
      });
      expect(await failuresOf(owner, messageId)).toBeUndefined();
    } finally {
      await hold.release();
    }
    await waitForEmptyQueue(queues.commands, { timeoutMs: 20_000 });
    expect<unknown[]>([
      await debits(owner, w.id),
      await failuresOf(owner, messageId),
    ]).toEqual([["25.00"], undefined]);
  },
);

needs("consumer")(
  "I-5.5: with the dead letters out of reach a permanent error leaves the origin in the queue, tried again later, and nothing is lost",
  async () => {
    const missing = `http://127.0.0.1:${TEST_SQS_PORT}/000000000000/missing-${uuid().slice(-8)}.fifo`;
    const { app, queues } = await boot({ SQS_DLQ_URL: missing });
    const w = await wallet(app);
    await send(queues, {
      ...bet(w, "1.00"),
      money: { amount: "1.5", currency: "BRL" },
    } as SubmitBody); // INVALID_MONEY: permanent
    await pollUntil(async () => (await metricValue(app, RETRIES)) >= 2, {
      timeoutMs: 20_000,
      intervalMs: 100,
      description: "two attempts to write the dead letters",
    });
    expect(await stillThere(queues.commands)).toBe(1); // never deleted
    expect(
      await metricValue(
        app,
        /^dlq_messages_total\{reason="INVALID_MONEY"\} (\d+)$/m,
      ),
    ).toBe(0);
  },
);

needs("consumer")(
  "a database that goes away is not the message's fault: nothing is counted, the message waits, and it is applied once when the database is back",
  async () => {
    const { app, queues, owner, proxy } = await boot(
      {
        BREAKER_COOLDOWN_MIN_MS: "200",
        BREAKER_COOLDOWN_MAX_MS: "800",
        MESSAGE_MAX_FAILURES: "2",
      },
      { proxy: true },
    );
    const w = await wallet(app);
    const messageId = `msg-${uuid()}`;
    proxy!.setMode("drop");
    await send(queues, bet(w, "25.00"), { messageId });
    await pollUntil(() => app.services.breaker.state !== "closed", {
      timeoutMs: 15_000,
      intervalMs: 50,
      description: "the breaker to open",
    });
    await Bun.sleep(1_500);
    proxy!.setMode("forward");
    await waitForEmptyQueue(queues.commands, { timeoutMs: 30_000 });
    expect<unknown[]>([
      await debits(owner, w.id),
      await failuresOf(owner, messageId),
      (await queueDepth(queues.dlq)).visible,
    ]).toEqual([["25.00"], undefined, 0]);
  },
);

needs("consumer")(
  "a handler that hangs is released as transient: the probe fails and the breaker opens, nothing is counted, and after the freeze the message is applied exactly once",
  async () => {
    const { app, queues, owner, proxy } = await boot(
      {
        HANDLER_TIMEOUT_MS: "1000",
        BREAKER_COOLDOWN_MIN_MS: "200",
        BREAKER_COOLDOWN_MAX_MS: "800",
      },
      { proxy: true },
    );
    const w = await wallet(app);
    const messageId = `msg-${uuid()}`;
    proxy!.setMode("blackhole");
    await send(queues, bet(w, "25.00"), { messageId });
    await pollUntil(() => app.services.breaker.state !== "closed", {
      timeoutMs: 20_000,
      intervalMs: 50,
      description:
        "the handler timeout and the failed probe to open the breaker",
    });
    expect(await failuresOf(owner, messageId)).toBeUndefined();
    proxy!.setMode("forward"); // the held bytes flow: the transaction that was stuck may commit now, and the redelivery meets it at the inbox
    await waitForEmptyQueue(queues.commands, { timeoutMs: 40_000 });
    expect<unknown[]>([
      await debits(owner, w.id),
      await inboxCount(owner, messageId),
      await failuresOf(owner, messageId),
      (await queueDepth(queues.dlq)).visible,
    ]).toEqual([["25.00"], 1, undefined, 0]);
  },
);
