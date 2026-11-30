// I-7.1: the status table of POST /wagering/transactions, one row per case and each with its replay, answered by another instance than the
// first. A replay is the same status as the first answer (the 201 is the one that becomes 200), because what is stored is what is answered.
import { afterAll, expect } from "bun:test";
import { businessHash } from "../../../src/modules/wagering/domain/idempotency";
import {
  type SubmitBody,
  money,
  uuid,
  wagerBody,
} from "../../support/builders";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { holdRowLock } from "../../support/sql";
import {
  type Suite,
  bet,
  bootSuite,
  openWallet,
} from "../../concurrency/_setup";
import { insertTransaction, transactionRow } from "../schema/_rows";

let main: Promise<Suite> | undefined;
let tight: Promise<Suite> | undefined;
const suite = () => (main ??= bootSuite({ instances: 3 }));
// An instance that gives up on a lock after a second and keeps one request waiting per wallet: the 503 rows need a lock held from outside.
const tightSuite = () =>
  (tight ??= bootSuite({
    instances: 1,
    env: { LOCK_TIMEOUT_MS: "1000", WALLET_MAX_QUEUE: "1" },
  }));
afterAll(async () => {
  for (const booting of [main, tight])
    await (await booting?.catch(() => undefined))?.stop();
});

interface Row {
  name: string;
  // What is sent, after whatever the row needs to have in place.
  arrange(s: Suite): Promise<{ body: SubmitBody; key?: string | null }>;
  first: { status: number; body: Record<string, unknown> };
  replay: { status: number; body: Record<string, unknown> };
  sameTransaction?: boolean; // the replay names the transaction of the first answer
}

const ROWS: Row[] = [
  {
    name: "a new BET",
    arrange: async (s) => ({
      body: bet(await openWallet(s.apis[2]!, "100.00"), "10.00", `t-${uuid()}`),
    }),
    first: {
      status: 201,
      body: {
        status: "PROCESSED",
        balance: money("90.00"),
        idempotentReplay: false,
      },
    },
    replay: {
      status: 200,
      body: {
        status: "PROCESSED",
        balance: money("90.00"),
        idempotentReplay: true,
      },
    },
    sameTransaction: true,
  },
  {
    name: "a BET the wallet cannot pay",
    arrange: async (s) => ({
      body: bet(await openWallet(s.apis[2]!, "10.00"), "50.00", `t-${uuid()}`),
    }),
    first: {
      status: 422,
      body: {
        status: "REJECTED",
        failureCode: "INSUFFICIENT_FUNDS",
        balance: money("10.00"),
        idempotentReplay: false,
      },
    },
    replay: {
      status: 422,
      body: {
        status: "REJECTED",
        failureCode: "INSUFFICIENT_FUNDS",
        balance: money("10.00"),
        idempotentReplay: true,
      },
    },
    sameTransaction: true,
  },
  {
    // here it is the 202 and its replay; the one that was PENDING first and is resolved later needs the worker, and is in test/integration/worker (I-8.1, I-8.3)
    name: "a REFUND whose BET has not arrived",
    arrange: async (s) => ({
      body: wagerBody({
        wallet: await openWallet(s.apis[2]!, "100.00"),
        kind: "REFUND",
        amount: "10.00",
        reference: `bet-${uuid()}`,
      }),
    }),
    first: {
      status: 202,
      body: { status: "PENDING_REFERENCE", idempotentReplay: false },
    },
    replay: {
      status: 202,
      body: { status: "PENDING_REFERENCE", idempotentReplay: true },
    },
    sameTransaction: true,
  },
  {
    name: "a request without the Idempotency-Key",
    arrange: async (s) => ({
      body: bet(await openWallet(s.apis[2]!, "100.00"), "1.00", `t-${uuid()}`),
      key: null,
    }),
    first: {
      status: 400,
      body: { errorCode: "MISSING_IDEMPOTENCY_KEY", retryable: false },
    },
    replay: {
      status: 400,
      body: { errorCode: "MISSING_IDEMPOTENCY_KEY", retryable: false },
    },
  },
  {
    name: "a key used again for another request",
    arrange: async (s) => {
      const body = bet(
        await openWallet(s.apis[2]!, "100.00"),
        "1.00",
        `t-${uuid()}`,
      );
      expect((await s.apis[2]!.submit(body)).status).toBe(201);
      return { body: { ...body, money: money("2.00") } }; // same key (the default one), another amount
    },
    first: {
      status: 409,
      body: { errorCode: "IDEMPOTENCY_CONFLICT", retryable: false },
    },
    replay: {
      status: 409,
      body: { errorCode: "IDEMPOTENCY_CONFLICT", retryable: false },
    },
  },
  {
    name: "an external id used again under another key",
    arrange: async (s) => {
      const body = bet(
        await openWallet(s.apis[2]!, "100.00"),
        "1.00",
        `t-${uuid()}`,
      );
      expect((await s.apis[2]!.submit(body)).status).toBe(201);
      return { body, key: `another-${uuid()}` };
    },
    first: {
      status: 409,
      body: { errorCode: "EXTERNAL_TRANSACTION_CONFLICT", retryable: false },
    },
    replay: {
      status: 409,
      body: { errorCode: "EXTERNAL_TRANSACTION_CONFLICT", retryable: false },
    },
  },
  {
    name: "a wallet that does not exist",
    arrange: async () => ({
      body: bet(
        { id: uuid(), playerId: uuid(), balance: money("0.00"), version: 1 },
        "1.00",
        `t-${uuid()}`,
      ),
    }),
    first: {
      status: 422,
      body: { errorCode: "WALLET_NOT_FOUND", retryable: false },
    },
    replay: {
      status: 422,
      body: { errorCode: "WALLET_NOT_FOUND", retryable: false },
    }, // nothing was stored: it is answered again, not replayed
  },
  {
    // The one row where a 500 is the right answer: a rule of the schema was broken once and the failure was stored; it is the same answer every time.
    name: "a transaction that was stored as FAILED",
    arrange: async (s) => {
      const w = await openWallet(s.apis[2]!, "100.00");
      const body = bet(w, "1.00", `t-${uuid()}`);
      await insertTransaction(
        s.sql,
        transactionRow(w.id, {
          providerId: body.providerId,
          externalTransactionId: body.externalTransactionId,
          idempotencyKey: `${body.providerId}:${body.externalTransactionId}`,
          payloadHash: businessHash(body),
          playerId: w.playerId,
          roundId: body.roundId,
          gameId: body.gameId,
          kind: "BET",
          amount: "1.00",
          status: "FAILED",
          failureCode: "INTERNAL_INVARIANT_VIOLATION",
          processedAt: new Date().toISOString(),
        }),
      );
      return { body };
    },
    first: {
      status: 500,
      body: { errorCode: "INTERNAL_INVARIANT_VIOLATION", retryable: false },
    },
    replay: {
      status: 500,
      body: { errorCode: "INTERNAL_INVARIANT_VIOLATION", retryable: false },
    },
  },
];

for (const row of ROWS) {
  needs("submit")(
    `${row.name}: ${row.first.status}, and its replay ${row.replay.status}`,
    async () => {
      const s = await suite();
      const { body, key } = await row.arrange(s);
      const first = await s.apis[0]!.submit(body, { key });
      expect(first.status).toBe(row.first.status);
      expect(first.body).toMatchObject(row.first.body);
      const replay = await s.apis[1]!.submit(body, { key }); // another instance: what is stored is what is answered, whoever answers
      expect(replay.status).toBe(row.replay.status);
      expect(replay.body).toMatchObject(row.replay.body);
      if (row.sameTransaction)
        expect(replay.body.transactionId).toBe(first.body.transactionId);
    },
  );
}

needs("submit")(
  "a wallet held for longer than the lock timeout is 503 LOCK_TIMEOUT with Retry-After, never a 500, stores nothing, and the same request then succeeds as a new one",
  async () => {
    const s = await tightSuite();
    const api = s.apis[0]!;
    const w = await openWallet(api, "100.00");
    const body = bet(w, "1.00", `t-${uuid()}`);
    const hold = await holdRowLock(s.db.url, "wallets", w.id);
    const started = performance.now();
    try {
      const refused = await api.submit(body);
      expect([
        refused.status,
        refused.body.errorCode,
        refused.body.retryable,
        refused.headers.get("retry-after"),
      ]).toEqual([503, "LOCK_TIMEOUT", true, "1"]);
      expect(performance.now() - started).toBeGreaterThanOrEqual(900); // it waited for the lock, up to the timeout, and then gave up
    } finally {
      await hold.release();
    }
    const [{ n }] = await s.sql.query<{ n: number }>(
      "select count(*)::int as n from wager_transactions where wallet_id = $1 and kind = $2",
      [w.id, "BET"],
    );
    expect(n).toBe(0);
    const again = await api.submit(body);
    expect([
      again.status,
      again.body.status,
      again.body.idempotentReplay,
    ]).toEqual([201, "PROCESSED", false]);
  },
);

needs("submit")(
  "a wallet that already has one request in flight and one waiting answers the next one 503 WALLET_BUSY with Retry-After, and the two that were waiting then succeed",
  async () => {
    const s = await tightSuite();
    const api = s.apis[0]!;
    const w = await openWallet(api, "100.00");
    const hold = await holdRowLock(s.db.url, "wallets", w.id);
    const sent: Promise<{ status: number }>[] = [];
    try {
      sent.push(api.submit(bet(w, "1.00", `t-${uuid()}`))); // takes the one place in flight and blocks on the lock
      await pollUntil(
        async () =>
          (
            await s.sql.query<{ n: number }>(
              `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            )
          )[0]!.n > 0,
        {
          timeoutMs: 5_000,
          intervalMs: 20,
          description: "the first request to wait for the lock",
        },
      );
      sent.push(api.submit(bet(w, "1.00", `t-${uuid()}`))); // waits for its turn in the queue of the wallet
      await Bun.sleep(150);
      const busy = await api.submit(bet(w, "1.00", `t-${uuid()}`));
      expect([
        busy.status,
        busy.body.errorCode,
        busy.body.retryable,
        busy.headers.get("retry-after"),
      ]).toEqual([503, "WALLET_BUSY", true, "1"]);
    } finally {
      await hold.release();
    }
    expect((await Promise.all(sent)).map((r) => r.status)).toEqual([201, 201]);
  },
);
