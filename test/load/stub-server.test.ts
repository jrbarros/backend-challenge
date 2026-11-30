import { afterEach, expect, test } from "bun:test";
import { ApiClient } from "../support/api-client";
import { type SubmitBody, wagerBody } from "../support/builders";
import { openFixtureDatabase } from "../support/fixtures/ledger-seed";
import { assertSystemConsistent } from "../support/invariants";
import { OutcomeLedger } from "../support/outcome-ledger";
import type { SuiteDatabase } from "../support/suite-database";
import { reconcileRun } from "./lib/reconcile";
import { startStubServer } from "./stub-server";

const stubs: { close(): Promise<void> }[] = [];
const databases: SuiteDatabase[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
  for (const db of databases.splice(0)) await db.drop();
});
async function start(o: Parameters<typeof startStubServer>[0] = {}) {
  const stub = await startStubServer(o);
  stubs.push(stub);
  return { stub, api: new ApiClient(stub.baseUrl) };
}
const open = async (api: ApiClient, balance = "100.00") =>
  api.createWallet({
    playerId: crypto.randomUUID(),
    initialBalance: { amount: balance, currency: "BRL" },
  });

test("a wallet is created with its balance and can be read; the same player and currency again is a conflict", async () => {
  const { stub, api } = await start();
  const w = await open(api, "1000.00");
  expect(w).toMatchObject({
    balance: { amount: "1000.00", currency: "BRL" },
    version: 1,
  });
  expect(await api.getWallet(w.id)).toEqual(w);
  expect(stub.walletBalances()).toEqual(new Map([[w.id, "1000.00"]]));
  await expect(
    api.createWallet({
      playerId: w.playerId,
      initialBalance: { amount: "1.00", currency: "BRL" },
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(api.getWallet("nope")).rejects.toMatchObject({ status: 404 });
});

test("replays the same key as idempotentReplay:true, with the answer of the first time and no second effect", async () => {
  const { stub, api } = await start();
  const w = await open(api);
  const body = wagerBody({
    wallet: w,
    kind: "BET",
    amount: "25.00",
    externalId: "tx-1",
  });
  const first = await api.submit(body);
  expect([
    first.status,
    first.body.status,
    first.body.idempotentReplay,
    first.body.balance,
  ]).toEqual([201, "PROCESSED", false, { amount: "75.00", currency: "BRL" }]);
  const again = await api.submit(body);
  expect([
    again.status,
    again.body.idempotentReplay,
    again.body.transactionId,
    again.body.balance,
  ]).toEqual([
    200,
    true,
    first.body.transactionId,
    { amount: "75.00", currency: "BRL" },
  ]);
  expect(stub.walletBalances().get(w.id)).toBe("75.00");
});

test("the same key with another payload is a conflict, and a missing key is a bad request", async () => {
  const { api } = await start();
  const w = await open(api);
  await api.submit(
    wagerBody({ wallet: w, kind: "BET", amount: "25.00", externalId: "tx-1" }),
  );
  const other = await api.submit(
    wagerBody({ wallet: w, kind: "BET", amount: "26.00", externalId: "tx-1" }),
  );
  expect(other.status).toBe(409);
  expect(
    (
      await api.submit(wagerBody({ wallet: w, kind: "BET", amount: "1.00" }), {
        key: null,
      })
    ).status,
  ).toBe(400);
});

test("a BET above the balance is 422 INSUFFICIENT_FUNDS with no effect, and asking again gets the same answer", async () => {
  const { stub, api } = await start();
  const w = await open(api, "10.00");
  const body = wagerBody({
    wallet: w,
    kind: "BET",
    amount: "80.00",
    externalId: "tx-1",
  });
  const first = await api.submit(body);
  expect([first.status, first.body.status, first.body.failureCode]).toEqual([
    422,
    "REJECTED",
    "INSUFFICIENT_FUNDS",
  ]);
  const again = await api.submit(body);
  expect([
    again.status,
    again.body.failureCode,
    again.body.idempotentReplay,
  ]).toEqual([422, "INSUFFICIENT_FUNDS", true]);
  expect(stub.walletBalances().get(w.id)).toBe("10.00");
});

test("WIN credits, LOSS moves nothing, and a reversal gives back what it reverses, once", async () => {
  const { stub, api } = await start();
  const w = await open(api, "100.00");
  const bet = wagerBody({
    wallet: w,
    kind: "BET",
    amount: "30.00",
    externalId: "bet-1",
  });
  expect((await api.submit(bet)).status).toBe(201); // 70.00
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: w,
          kind: "WIN",
          amount: "5.50",
          externalId: "win-1",
        }),
      )
    ).status,
  ).toBe(201); // 75.50
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: w,
          kind: "LOSS",
          amount: "9.00",
          externalId: "loss-1",
        }),
      )
    ).status,
  ).toBe(201); // 75.50
  expect(stub.walletBalances().get(w.id)).toBe("75.50");
  const refund = await api.submit(
    wagerBody({
      wallet: w,
      kind: "REFUND",
      amount: "30.00",
      externalId: "r-1",
      reference: "bet-1",
    }),
  );
  expect([refund.status, refund.body.balance.amount]).toEqual([201, "105.50"]);
  const second = await api.submit(
    wagerBody({
      wallet: w,
      kind: "ROLLBACK",
      amount: "30.00",
      externalId: "rb-1",
      reference: "bet-1",
    }),
  );
  expect([second.status, second.body.failureCode]).toEqual([
    422,
    "ALREADY_REVERSED",
  ]);
  const missing = await api.submit(
    wagerBody({
      wallet: w,
      kind: "REFUND",
      amount: "1.00",
      externalId: "r-2",
      reference: "nowhere",
    }),
  );
  expect([missing.status, missing.body.failureCode]).toEqual([
    422,
    "REFERENCE_NOT_FOUND",
  ]);
  expect(stub.walletBalances().get(w.id)).toBe("105.50");
});

test("a BET of exactly the balance goes through, and the wallet version moves with the effects only", async () => {
  const { api } = await start();
  const w = await open(api, "10.00");
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: w,
          kind: "BET",
          amount: "10.00",
          externalId: "all-in",
        }),
      )
    ).body.balance,
  ).toEqual({ amount: "0.00", currency: "BRL" });
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: w,
          kind: "LOSS",
          amount: "1.00",
          externalId: "loss",
        }),
      )
    ).status,
  ).toBe(201);
  expect((await api.getWallet(w.id)).version).toBe(2); // opened at 1, one effect
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: w,
          kind: "BET",
          amount: "0.01",
          externalId: "one-cent-too-many",
        }),
      )
    ).status,
  ).toBe(422);
});

test("a reversal of a transaction of another wallet is not found, and a kind nobody knows is a bad request", async () => {
  const { api } = await start();
  const [a, b] = [await open(api), await open(api)];
  await api.submit(
    wagerBody({ wallet: a, kind: "BET", amount: "5.00", externalId: "bet-a" }),
  );
  const foreign = await api.submit(
    wagerBody({
      wallet: b,
      kind: "REFUND",
      amount: "5.00",
      externalId: "r-b",
      reference: "bet-a",
    }),
  );
  expect([foreign.status, foreign.body.failureCode]).toEqual([
    422,
    "REFERENCE_NOT_FOUND",
  ]);
  expect(
    (
      await api.submit({
        ...wagerBody({ wallet: a, kind: "BET", amount: "1.00" }),
        kind: "TELEPORT",
      } as never)
    ).status,
  ).toBe(400);
  expect(
    (
      await api.submit({
        ...wagerBody({ wallet: a, kind: "BET", amount: "1.00" }),
        money: { amount: "0.00", currency: "BRL" },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await api.submit({
        ...wagerBody({ wallet: a, kind: "BET", amount: "1.00" }),
        money: { amount: "1.00", currency: "USD" },
      })
    ).body.failureCode,
  ).toBe("CURRENCY_MISMATCH");
});

test("an unknown wallet, a body that is not a transaction and an OPENING kind are refused", async () => {
  const { api } = await start();
  const w = await open(api);
  expect(
    (
      await api.submit(
        wagerBody({
          wallet: { id: crypto.randomUUID(), playerId: "p" },
          kind: "BET",
          amount: "1.00",
        }),
      )
    ).status,
  ).toBe(404);
  const opening = {
    ...wagerBody({ wallet: w, kind: "BET", amount: "1.00" }),
    kind: "OPENING",
  } as never;
  expect((await api.submit(opening)).status).toBe(400);
  const res = await fetch(
    `${(api as unknown as { baseUrl: string }).baseUrl}/wagering/transactions`,
    {
      method: "POST",
      headers: { "idempotency-key": "k", "content-type": "application/json" },
      body: '{"nope":1}',
    },
  );
  expect(res.status).toBe(400);
});

test("/metrics is valid text with the names of the contract, and the counters move", async () => {
  const { api } = await start();
  const w = await open(api);
  const body = wagerBody({ wallet: w, kind: "BET", amount: "1.00" });
  await api.submit(body);
  await api.submit(body);
  await api.submit({ ...body, money: { amount: "2.00", currency: "BRL" } });
  expect(
    await api.metric("wager_transactions_total", {
      status: "PROCESSED",
      kind: "BET",
    }),
  ).toBe(1);
  expect(await api.metric("idempotent_replays_total")).toBe(1);
  expect(await api.metric("idempotency_conflicts_total")).toBe(1);
  await api.submit(
    wagerBody({
      wallet: w,
      kind: "BET",
      amount: "999.00",
      externalId: "too-much",
    }),
  ); // refused for the funds
  expect(
    await api.metric("wager_transactions_total", {
      status: "REJECTED",
      kind: "BET",
    }),
  ).toBe(1);
  expect(
    await api.metric("wager_transactions_total", {
      status: "PROCESSED",
      kind: "BET",
    }),
  ).toBe(1);
  for (const name of [
    "circuit_breaker_open",
    "outbox_lag_seconds",
    "outbox_pending_total",
    "dlq_messages_total",
    "retries_total",
  ])
    expect(await api.metric(name)).toBe(0);
});

test("a stall on the first 500 ms delays every response until then", async () => {
  const begun = performance.now();
  const { api } = await start({ stallFirstMs: 500 });
  const seen: number[] = [];
  await Promise.all(
    [0, 1, 2].map(async () => {
      await api.health("live");
      seen.push(performance.now() - begun);
    }),
  );
  expect(Math.min(...seen)).toBeGreaterThanOrEqual(480);
  const after = performance.now();
  await api.createWallet({
    playerId: "p",
    initialBalance: { amount: "1.00", currency: "BRL" },
  });
  expect(performance.now() - after).toBeLessThan(200); // nothing held back once the stall is over
});

test("stallFor holds the requests that come in during the next N ms until the end of it, and only those", async () => {
  const { stub, api } = await start();
  await api.health("live"); // nothing is held before
  stub.stallFor(400);
  const t0 = performance.now();
  await api.health("live");
  expect(performance.now() - t0).toBeGreaterThanOrEqual(380);
  const t1 = performance.now();
  await api.health("live");
  expect(performance.now() - t1).toBeLessThan(100); // the stall is over
});

test("latency is added to every response, fixed or from a function", async () => {
  const fixed = await start({ latencyMs: 80 });
  const t0 = performance.now();
  await fixed.api.createWallet({
    playerId: "p",
    initialBalance: { amount: "1.00", currency: "BRL" },
  });
  expect(performance.now() - t0).toBeGreaterThanOrEqual(75);
  let calls = 0;
  const varying = await start({ latencyMs: () => (++calls === 1 ? 0 : 60) });
  await varying.api.health("live");
  const t1 = performance.now();
  await varying.api.health("live");
  expect(performance.now() - t1).toBeGreaterThanOrEqual(55);
  expect(calls).toBe(2);
});

test("failRate 1 answers every request with a 500, and 0 never does", async () => {
  const broken = await start({ failRate: 1 });
  expect((await broken.api.health("live")).status).toBe(500);
  expect(
    (
      await broken.api.submit(
        wagerBody({
          wallet: { id: "w", playerId: "p" },
          kind: "BET",
          amount: "1.00",
        }),
      )
    ).status,
  ).toBe(500);
  const fine = await start({ failRate: 0 });
  expect((await fine.api.health("live")).status).toBe(200);
});

test("health answers, an unknown path is a 404, and close() frees the port", async () => {
  const { stub, api } = await start();
  expect(await api.health("live")).toEqual({
    status: 200,
    body: { status: "ok" },
  });
  expect((await fetch(`${stub.baseUrl}/nowhere`)).status).toBe(404);
  await stub.close();
  await expect(fetch(`${stub.baseUrl}/health/live`)).rejects.toThrow();
});

// What a client of the stub knows: it records every answer, as the load generator does, and opens the fixture database the rows are written to.
async function client(o: Parameters<typeof startStubServer>[0] = {}) {
  const { stub, api } = await start(o);
  const db = await openFixtureDatabase();
  databases.push(db);
  const outcomes = new OutcomeLedger();
  const initial = new Map<string, string>();
  return {
    stub,
    db,
    outcomes,
    initial,
    api,
    async wallet(balance: string) {
      const w = await open(api, balance);
      initial.set(w.id, balance);
      return w;
    },
    async send(body: SubmitBody, refKind?: string) {
      const res = await api.submit(body);
      outcomes.record({
        key: `${body.providerId}:${body.externalTransactionId}`,
        walletId: body.walletId,
        kind: body.kind,
        refKind,
        amount: body.money.amount,
        status: res.status,
        transactionId: res.body.transactionId,
        replay: res.body.idempotentReplay === true,
      });
      return res;
    },
  };
}

test("persist writes what the stub holds as rows that satisfy the invariants and the reconciliation", async () => {
  const c = await client();
  const rich = await c.wallet("1000.00");
  const poor = await c.wallet("0.00"); // opened with nothing: no opening, no entry
  await c.send(
    wagerBody({ wallet: rich, kind: "BET", amount: "25.00", externalId: "b1" }),
  );
  await c.send(
    wagerBody({ wallet: rich, kind: "WIN", amount: "10.00", externalId: "w1" }),
  );
  await c.send(
    wagerBody({ wallet: rich, kind: "LOSS", amount: "5.00", externalId: "l1" }),
  );
  await c.send(
    wagerBody({
      wallet: rich,
      kind: "BET",
      amount: "5000.00",
      externalId: "big",
    }),
  ); // 422
  const bet = wagerBody({
    wallet: rich,
    kind: "BET",
    amount: "40.00",
    externalId: "b2",
  });
  await c.send(bet);
  await c.send(
    {
      ...bet,
      kind: "REFUND",
      externalTransactionId: "b2-refund",
      referenceExternalTransactionId: "b2",
    },
    "BET",
  );
  await c.send(bet); // a replay: no second row
  await c.send(
    wagerBody({ wallet: poor, kind: "BET", amount: "1.00", externalId: "p1" }),
  ); // 422
  await c.stub.persist(c.db.sql);

  await assertSystemConsistent(c.db.sql);
  expect(await reconcileRun(c.db.sql, c.outcomes, c.initial)).toEqual({
    ok: true,
    wallets: 2,
    divergences: [],
  });
  const q = <T>(text: string) => c.db.sql.query<T>(text);
  expect(
    await q(
      "select balance::text as balance, version from wallets order by balance desc",
    ),
  ).toEqual([
    { balance: "985.00", version: 5 },
    { balance: "0.00", version: 1 },
  ]); // 1000 - 25 + 10 - 40 + 40
  expect(
    await q(
      "select kind, status, failure_code, count(*)::int as n from wager_transactions group by kind, status, failure_code order by kind, status",
    ),
  ).toEqual([
    { kind: "BET", status: "PROCESSED", failure_code: null, n: 2 },
    {
      kind: "BET",
      status: "REJECTED",
      failure_code: "INSUFFICIENT_FUNDS",
      n: 2,
    },
    { kind: "LOSS", status: "PROCESSED", failure_code: null, n: 1 },
    { kind: "OPENING", status: "PROCESSED", failure_code: null, n: 1 }, // only the wallet that had a balance
    { kind: "REFUND", status: "PROCESSED", failure_code: null, n: 1 },
    { kind: "WIN", status: "PROCESSED", failure_code: null, n: 1 },
  ]);
  expect(
    await q("select count(*)::int as n from wallet_ledger_entries"),
  ).toEqual([{ n: 5 }]); // opening, b1, w1, b2, the refund
  expect(
    await q(
      `select count(*)::int as n from wager_transactions r join wager_transactions b on b.id = r.reference_transaction_id where r.kind = 'REFUND' and b.external_transaction_id = 'b2'`,
    ),
  ).toEqual([{ n: 1 }]);
  expect(
    await q(
      `select result_balance_amount::text as balance, result_balance_currency as currency from wager_transactions where external_transaction_id = 'b1'`,
    ),
  ).toEqual([{ balance: "975.00", currency: "BRL" }]);
  // column by column, for one transaction of each sort
  expect(
    await q(
      `select provider_id, external_transaction_id, idempotency_key, wallet_id::text as wallet_id, kind, amount::text as amount, currency, status from wager_transactions where external_transaction_id = 'b1'`,
    ),
  ).toEqual([
    {
      provider_id: "provider-a",
      external_transaction_id: "b1",
      idempotency_key: "provider-a:b1",
      wallet_id: rich.id,
      kind: "BET",
      amount: "25.00",
      currency: "BRL",
      status: "PROCESSED",
    },
  ]);
  expect(
    await q(
      `select e.wallet_id::text as wallet_id, e.direction, e.amount::text as amount, e.currency, e.balance_before::text as before, e.balance_after::text as after, e.wallet_version as version from wallet_ledger_entries e join wager_transactions t on t.id = e.transaction_id where t.external_transaction_id = 'b1'`,
    ),
  ).toEqual([
    {
      wallet_id: rich.id,
      direction: "DEBIT",
      amount: "25.00",
      currency: "BRL",
      before: "1000.00",
      after: "975.00",
      version: 2,
    },
  ]);
  expect(
    await q(
      `select e.direction, e.amount::text as amount, e.balance_before::text as before, e.balance_after::text as after, e.wallet_version as version from wallet_ledger_entries e join wager_transactions t on t.id = e.transaction_id where t.kind = 'REFUND'`,
    ),
  ).toEqual([
    {
      direction: "CREDIT",
      amount: "40.00",
      before: "945.00",
      after: "985.00",
      version: 5,
    },
  ]);
  expect(
    await q(
      `select provider_id, external_transaction_id, idempotency_key, amount::text as amount, result_balance_amount::text as balance from wager_transactions where kind = 'OPENING'`,
    ),
  ).toEqual([
    {
      provider_id: "system",
      external_transaction_id: rich.id,
      idempotency_key: `opening:${rich.id}`,
      amount: "1000.00",
      balance: "1000.00",
    },
  ]);
  expect(
    await q(
      `select e.direction, e.amount::text as amount, e.balance_before::text as before, e.balance_after::text as after, e.wallet_version as version from wallet_ledger_entries e join wager_transactions t on t.id = e.transaction_id where t.kind = 'OPENING'`,
    ),
  ).toEqual([
    {
      direction: "CREDIT",
      amount: "1000.00",
      before: "0.00",
      after: "1000.00",
      version: 1,
    },
  ]);
  expect(
    await q(
      `select external_transaction_id, failure_code, result_balance_amount, result_balance_currency, reference_transaction_id from wager_transactions where status = 'REJECTED' order by external_transaction_id`,
    ),
  ).toEqual([
    {
      external_transaction_id: "big",
      failure_code: "INSUFFICIENT_FUNDS",
      result_balance_amount: null,
      result_balance_currency: null,
      reference_transaction_id: null,
    },
    {
      external_transaction_id: "p1",
      failure_code: "INSUFFICIENT_FUNDS",
      result_balance_amount: null,
      result_balance_currency: null,
      reference_transaction_id: null,
    },
  ]);
  expect(
    await q(
      `select player_id::text as player, currency from wallets where id = '${rich.id}'`,
    ),
  ).toEqual([{ player: rich.playerId, currency: "BRL" }]);
});

test("persist writes in chunks: more rows than one chunk arrive whole", async () => {
  const c = await client();
  const w = await c.wallet("1000.00");
  await Promise.all(
    Array.from({ length: 50 }, async (_, lane) => {
      for (let i = 0; i < 102; i++)
        await c.send(
          wagerBody({
            wallet: w,
            kind: "BET",
            amount: "0.01",
            externalId: `b-${lane}-${i}`,
          }),
        );
    }),
  ); // 5100 BETs
  await c.stub.persist(c.db.sql);
  expect(
    await c.db.sql.query(
      "select (select count(*) from wager_transactions)::int as transactions, (select count(*) from wallet_ledger_entries)::int as entries",
    ),
  ).toEqual([{ transactions: 5_101, entries: 5_101 }]); // and the opening
  await assertSystemConsistent(c.db.sql);
  expect((await reconcileRun(c.db.sql, c.outcomes, c.initial)).ok).toBe(true);
}, 60_000);

test("persist with nothing to write writes nothing", async () => {
  const c = await client();
  await c.stub.persist(c.db.sql);
  expect(
    await c.db.sql.query(
      "select (select count(*) from wallets)::int as w, (select count(*) from wager_transactions)::int as t, (select count(*) from wallet_ledger_entries)::int as e",
    ),
  ).toEqual([{ w: 0, t: 0, e: 0 }]);
});

test("duplicateEffectAt applies that effect a second time as a transaction of its own: consistent with itself, wrong about what the client was told", async () => {
  const c = await client({ duplicateEffectAt: 3 });
  const w = await c.wallet("1000.00");
  for (let i = 1; i <= 4; i++)
    await c.send(
      wagerBody({
        wallet: w,
        kind: "BET",
        amount: "1.00",
        externalId: `b${i}`,
      }),
    );
  await c.send(
    wagerBody({ wallet: w, kind: "LOSS", amount: "1.00", externalId: "l1" }),
  ); // moves nothing: not an effect, not counted
  await c.stub.persist(c.db.sql);
  await assertSystemConsistent(c.db.sql); // the system holds together
  const result = await reconcileRun(c.db.sql, c.outcomes, c.initial);
  expect(result.ok).toBe(false);
  expect(result.divergences.map((d) => d.rule)).toEqual([
    "balance-matches-record",
  ]); // and only the record of the client says it is wrong
  expect(result.divergences[0]!.detail).toMatch(/995(\.00)?.*996(\.00)?/); // 1000 - 5 in the system, 1000 - 4 promised
  expect(
    await c.db.sql.query(
      `select kind, status, result_balance_amount::text as balance from wager_transactions where external_transaction_id = 'b3-again'`,
    ),
  ).toEqual([{ kind: "BET", status: "PROCESSED", balance: "996.00" }]); // the second effect is a transaction of its own
  expect(c.stub.walletBalances().get(w.id)).toBe("995.00");
});

test("duplicateEffectAt counts the effects and not the requests, and never takes a wallet below zero", async () => {
  const c = await client({ duplicateEffectAt: 2 });
  const w = await c.wallet("2.00");
  await c.send(
    wagerBody({ wallet: w, kind: "LOSS", amount: "1.00", externalId: "l1" }),
  ); // no effect
  await c.send(
    wagerBody({ wallet: w, kind: "BET", amount: "1.00", externalId: "b1" }),
  ); // the first effect
  await c.send(
    wagerBody({ wallet: w, kind: "BET", amount: "1.00", externalId: "b2" }),
  ); // the second: it would be applied twice, and there is 1.00 left for one
  expect(c.stub.walletBalances().get(w.id)).toBe("0.00"); // the second effect only once
  await c.stub.persist(c.db.sql);
  await assertSystemConsistent(c.db.sql);
  expect((await reconcileRun(c.db.sql, c.outcomes, c.initial)).ok).toBe(true);
});
