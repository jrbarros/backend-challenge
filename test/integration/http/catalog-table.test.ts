// I-7.8: the error catalog, from outside. For every code of ERROR_CATALOG a request that provokes it is sent to a real instance, and the answer
// has the status, the errorCode, `retryable` and `Retry-After` the catalog says, in problem+json. The table is a Record over ErrorCode, so a code
// added to the catalog without a row here is a compile error, and a code that no request can reach says why.
import { afterAll, expect } from "bun:test";
import { businessHash } from "../../../src/modules/wagering/domain/idempotency";
import { ERROR_CATALOG, type ErrorCode } from "../../../src/shared/errors";
import { money, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { holdRowLock } from "../../support/sql";
import {
  type Suite,
  bet,
  bootSuite,
  openWallet,
} from "../../concurrency/_setup";
import {
  insertTransaction,
  insertWallet,
  transactionRow,
} from "../schema/_rows";

let main: Promise<Suite> | undefined;
let strict: Promise<Suite> | undefined;
let overloaded: Promise<Suite> | undefined;
const overloadedSuite = () =>
  (overloaded ??= bootSuite({
    instances: 1,
    env: {
      APP_ROLES: "http",
      DB_POOL_MAX: "1",
      DB_QUEUE_MAX: "1",
      DB_QUEUE_WAIT_MS: "40",
      LOCK_TIMEOUT_MS: "2000",
    },
  }));
// One instance with a pool of proxies in front of Postgres, a lock timeout of a second and one place in the queue of a wallet.
const mainSuite = () =>
  (main ??= bootSuite({
    instances: 1,
    proxies: true,
    env: { LOCK_TIMEOUT_MS: "1000", WALLET_MAX_QUEUE: "1" },
  }));
// One whose statements may take 1 ms: a statement that has to wait for a lock is cancelled by the statement timeout before the lock timeout.
const strictSuite = () =>
  (strict ??= bootSuite({ instances: 1, env: { STATEMENT_TIMEOUT_MS: "1" } }));
afterAll(async () => {
  for (const booting of [main, strict, overloaded])
    await (await booting?.catch(() => undefined))?.stop();
});

interface Answer {
  status: number;
  type: string | null;
  retryAfter: string | null;
  body: Record<string, unknown>;
}
const answer = async (res: Response): Promise<Answer> => ({
  status: res.status,
  type: res.headers.get("content-type")?.split(";")[0] ?? null,
  retryAfter: res.headers.get("retry-after"),
  body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
});
const call = (
  s: Suite,
  method: string,
  path: string,
  o: { body?: unknown; key?: string | null } = {},
) =>
  fetch(`${s.cluster.instances[0]!.baseUrl}${path}`, {
    method,
    headers: {
      ...(o.body === undefined ? {} : { "content-type": "application/json" }),
      ...(o.key === null ? {} : { "idempotency-key": o.key ?? `c-${uuid()}` }),
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }).then(answer);
const submit = (s: Suite, body: unknown, key?: string | null) =>
  call(s, "POST", "/wagering/transactions", { body, key });
const waiting = async (s: Suite) =>
  (
    await s.sql.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )
  )[0]!.n > 0;

type Provoke = (s: Suite) => Promise<Answer>;
const unreachable = (why: string) => ({ why });
const PROVOKE: Record<ErrorCode, Provoke | { why: string }> = {
  INVALID_PAYLOAD: async (s) =>
    submit(s, {
      ...wagerBody({
        wallet: await openWallet(s.apis[0]!, "10.00"),
        kind: "BET",
        amount: "1.00",
      }),
      bonus: true,
    }),
  INVALID_MONEY: async (s) =>
    submit(s, {
      ...wagerBody({
        wallet: await openWallet(s.apis[0]!, "10.00"),
        kind: "BET",
        amount: "1.00",
      }),
      money: { amount: 1, currency: "BRL" },
    }),
  MISSING_IDEMPOTENCY_KEY: async (s) =>
    submit(
      s,
      wagerBody({
        wallet: await openWallet(s.apis[0]!, "10.00"),
        kind: "BET",
        amount: "1.00",
      }),
      null,
    ),
  INVALID_KIND: async (s) =>
    submit(s, {
      ...wagerBody({
        wallet: await openWallet(s.apis[0]!, "10.00"),
        kind: "BET",
        amount: "1.00",
      }),
      kind: "OPENING",
    }),
  INVALID_CURSOR: async (s) =>
    call(
      s,
      "GET",
      `/wallets/${(await openWallet(s.apis[0]!, "10.00")).id}/ledger?cursor=garbage`,
    ),
  IDEMPOTENCY_CONFLICT: async (s) => {
    const body = bet(
      await openWallet(s.apis[0]!, "10.00"),
      "1.00",
      `c-${uuid()}`,
    );
    expect((await s.apis[0]!.submit(body)).status).toBe(201);
    return submit(
      s,
      { ...body, money: money("2.00") },
      `${body.providerId}:${body.externalTransactionId}`,
    );
  },
  EXTERNAL_TRANSACTION_CONFLICT: async (s) => {
    const body = bet(
      await openWallet(s.apis[0]!, "10.00"),
      "1.00",
      `c-${uuid()}`,
    );
    expect((await s.apis[0]!.submit(body)).status).toBe(201);
    return submit(s, body, `another-${uuid()}`);
  },
  WALLET_ALREADY_EXISTS: async (s) => {
    const playerId = uuid();
    expect(
      (
        await call(s, "POST", "/wallets", {
          body: { playerId, initialBalance: money("1.00") },
        })
      ).status,
    ).toBe(201);
    return call(s, "POST", "/wallets", {
      body: { playerId, initialBalance: money("1.00") },
      key: null,
    });
  },
  WALLET_NOT_FOUND: (s) =>
    submit(
      s,
      bet(
        { id: uuid(), playerId: uuid(), balance: money("0.00"), version: 1 },
        "1.00",
        `c-${uuid()}`,
      ),
    ),
  TRANSACTION_NOT_FOUND: (s) =>
    call(s, "GET", `/wagering/transactions/${uuid()}`),
  ROUTE_NOT_FOUND: (s) => call(s, "GET", `/no/such/${uuid()}`),
  LOCK_TIMEOUT: async (s) => {
    const w = await openWallet(s.apis[0]!, "10.00");
    const hold = await holdRowLock(s.db.url, "wallets", w.id);
    try {
      return await submit(s, bet(w, "1.00", `c-${uuid()}`));
    } finally {
      await hold.release();
    }
  },
  WALLET_BUSY: async (s) => {
    const w = await openWallet(s.apis[0]!, "10.00");
    const hold = await holdRowLock(s.db.url, "wallets", w.id);
    const sent: Promise<Answer>[] = [];
    try {
      sent.push(submit(s, bet(w, "1.00", `c-${uuid()}`)));
      await pollUntil(() => waiting(s), {
        timeoutMs: 5_000,
        intervalMs: 20,
        description: "the first request to wait for the lock",
      });
      sent.push(submit(s, bet(w, "1.00", `c-${uuid()}`)));
      await Bun.sleep(150);
      return await submit(s, bet(w, "1.00", `c-${uuid()}`));
    } finally {
      await hold.release();
      await Promise.all(sent); // the two that waited finish before the next row starts
    }
  },
  SERVICE_BUSY: async () => {
    const s = await overloadedSuite();
    const [a, b] = [
      await openWallet(s.apis[0]!, "10.00"),
      await openWallet(s.apis[0]!, "10.00"),
    ];
    const held = await holdRowLock(s.db.url, "wallets", a.id);
    const owner = submit(s, bet(a, "1.00", `c-${uuid()}`));
    try {
      await pollUntil(() => waiting(s), {
        timeoutMs: 5000,
        intervalMs: 10,
        description: "the request to hold the single database slot",
      });
      const response = await submit(s, bet(b, "1.00", `c-${uuid()}`));
      expect((await s.apis[0]!.health("ready")).status).toBe(200);
      return response;
    } finally {
      await held.release();
      expect((await owner).status).toBe(201);
    }
  },
  DEPENDENCY_UNAVAILABLE: async (s) => {
    const w = await openWallet(s.apis[0]!, "10.00");
    s.proxies!.pg.setMode("drop");
    try {
      return await submit(s, bet(w, "1.00", `c-${uuid()}`));
    } finally {
      s.proxies!.pg.setMode("forward");
      await pollUntil(
        async () => (await s.apis[0]!.health("ready")).status === 200,
        {
          timeoutMs: 15_000,
          intervalMs: 200,
          description: "ready after Postgres came back",
        },
      );
    }
  },
  TRANSIENT_DB_ERROR: async () => {
    const s = await strictSuite();
    const w = await insertWallet(s.sql); // through the owner: with 1 ms per statement nothing else can be trusted to finish
    const hold = await holdRowLock(s.db.url, "wallets", w.id);
    try {
      return await submit(
        s,
        bet(
          {
            id: w.id,
            playerId: w.playerId,
            balance: money("0.00"),
            version: 1,
          },
          "1.00",
          `c-${uuid()}`,
        ),
      );
    } finally {
      await hold.release();
    }
  },
  INTERNAL_INVARIANT_VIOLATION: async (s) => {
    const w = await openWallet(s.apis[0]!, "10.00");
    const body = bet(w, "1.00", `c-${uuid()}`);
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
    return submit(s, body, `${body.providerId}:${body.externalTransactionId}`); // the key the row was stored under: another key would be a conflict
  },
  MESSAGE_ID_CONFLICT: unreachable(
    "only a message of the queue carries a message id: test/integration/consumer/inbox.test.ts provokes it",
  ),
  INTERNAL_ERROR: unreachable(
    "the net under every other mapping (an error nobody classified): errors.test.ts feeds it one, and no request is built to reach it",
  ),
};

for (const code of Object.keys(ERROR_CATALOG) as ErrorCode[]) {
  const provoke = PROVOKE[code];
  if (typeof provoke !== "function") continue;
  needs("submit", "queries")(
    `${code}: the answer is what the catalog says`,
    async () => {
      const entry = ERROR_CATALOG[code];
      const res = await provoke(await mainSuite());
      expect([
        res.status,
        res.type,
        res.body.errorCode,
        res.body.title,
        res.body.status,
        res.body.retryable,
      ]).toEqual([
        entry.status,
        "application/problem+json",
        code,
        code,
        entry.status,
        entry.retryable,
      ]);
      expect(res.retryAfter).toBe(
        entry.retryAfterS === undefined ? null : String(entry.retryAfterS),
      );
      expect([res.body.type, typeof res.body.correlationId]).toEqual([
        "about:blank",
        "string",
      ]);
    },
  );
}

needs("submit")(
  "every code of the catalog has a row, and a code with no request that reaches it says why",
  () => {
    expect(Object.keys(PROVOKE).sort()).toEqual(
      Object.keys(ERROR_CATALOG).sort(),
    );
    const unreached = Object.entries(PROVOKE).filter(
      ([, v]) => typeof v !== "function",
    );
    expect(unreached.map(([code]) => code).sort()).toEqual([
      "INTERNAL_ERROR",
      "MESSAGE_ID_CONFLICT",
    ]);
  },
);

needs("submit")(
  "an unknown route and an unsupported method answer with the same body shape: ROUTE_NOT_FOUND, 404",
  async () => {
    const s = await mainSuite();
    const route = await call(s, "GET", "/no/such/route");
    const method = await call(s, "PUT", "/wallets", { body: {} });
    const other = await call(s, "DELETE", `/wagering/transactions/${uuid()}`);
    for (const res of [route, method, other])
      expect([
        res.status,
        res.type,
        res.body.errorCode,
        res.body.retryable,
      ]).toEqual([404, "application/problem+json", "ROUTE_NOT_FOUND", false]);
    expect(Object.keys(method.body).sort()).toEqual(
      Object.keys(route.body).sort(),
    );
    expect(Object.keys(other.body).sort()).toEqual(
      Object.keys(route.body).sort(),
    );
  },
);
