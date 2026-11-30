import { afterEach, expect, test } from "bun:test";
import { ApiClient } from "../../support/api-client";
import { money, uuid, wagerBody } from "../../support/builders";
import { startStubServer } from "../stub-server";
import {
  newContext,
  runPhase,
  type LoadContext,
  type Scenario,
} from "./phases";
import { duplicateBurst } from "./scenarios/duplicate-burst";
import { manyWallets } from "./scenarios/many-wallets";
import { mixed } from "./scenarios/mixed";

const stubs: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});
async function stubbed(o: Parameters<typeof startStubServer>[0] = {}) {
  const stub = await startStubServer(o);
  stubs.push(stub);
  const api = new ApiClient(stub.baseUrl);
  return { stub, api, ctx: newContext([api, new ApiClient(stub.baseUrl)], 11) };
}

// A scenario of the tests: one rich wallet and new BETs of 1.00 (or what `make` says).
const plain = (
  make?: (ctx: LoadContext, n: number) => ReturnType<Scenario["next"]>,
): Scenario => {
  let n = 0;
  return {
    name: "plain",
    mode: "closed",
    async setup(ctx) {
      const w = await ctx.apis[0]!.createWallet({
        playerId: uuid(),
        initialBalance: money("1000000.00"),
      });
      ctx.wallets.push(w);
      ctx.initialBalances.set(w.id, "1000000.00");
    },
    next(ctx) {
      return make
        ? make(ctx, n++)
        : {
            body: wagerBody({
              wallet: ctx.wallets[0]!,
              kind: "BET",
              amount: "1.00",
            }),
          };
    },
  };
};
const closed = (concurrency: number) => ({
  mode: "closed" as const,
  concurrency,
});
// A wallet opened ahead of the phase (its setup does nothing), and a stall of 500 ms that starts now: the phase begins inside it.
const ready = async ({ stub, ctx }: Awaited<ReturnType<typeof stubbed>>) => {
  const w = await ctx.apis[0]!.createWallet({
    playerId: uuid(),
    initialBalance: money("1000000.00"),
  });
  ctx.wallets.push(w);
  ctx.initialBalances.set(w.id, "1000000.00");
  stub.stallFor(500);
};

test("throughput and percentiles are computed from the steady window only", async () => {
  // slow in the warm-up (the first 400 ms) and again in the cool-down (from 1250 ms, a little after the steady window ends so that nothing
  // that started inside it arrives late): only the 800 ms between them are measured
  const { stub, ctx } = await stubbed({
    latencyMs: () => {
      const t = performance.now() - t0;
      return t < 400 || t >= 1250 ? 120 : 5;
    },
  });
  let t0 = Number.NEGATIVE_INFINITY;
  const base = plain();
  const scenario = {
    ...base,
    async setup(c: LoadContext) {
      await base.setup(c);
      t0 = performance.now();
    },
  }; // the phase begins when its setup ends
  const result = await runPhase({
    scenario,
    ctx,
    warmupMs: 400,
    steadyMs: 800,
    cooldownMs: 300,
    load: closed(3),
  });
  expect(performance.now() - t0).toBeGreaterThanOrEqual(1_500); // the phase lasts what its three parts last
  expect(result).toMatchObject({
    name: "plain",
    mode: "closed",
    durationMs: 800,
  });
  expect(result.p99).toBeLessThan(60); // the 120 ms answers of the warm-up are not in it
  expect(result.requests).toBe(
    Object.values(result.byKind).reduce((a, b) => a + b, 0),
  );
  expect(result.throughputOk).toBe(result.byKind.ok / 0.8);
  expect(result.throughputOk).toBeGreaterThan(100); // 3 workers at about 7 ms an answer
  expect(result.errorRate).toBe(0);
  // ... and the ledger saw every request, warm-up and cool-down included: it matches the balance of the stub
  expect(ctx.outcomes.expectedBalances(ctx.initialBalances)).toEqual(
    stub.walletBalances(),
  );
});

test("the requests go to the instances in turn", async () => {
  const { ctx } = await stubbed();
  const calls = ctx.apis.map((api) => {
    let n = 0;
    const submit = api.submit.bind(api);
    api.submit = (...args) => {
      n++;
      return submit(...args);
    };
    return () => n;
  });
  await runPhase({
    scenario: plain(),
    ctx,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: closed(2),
  });
  const [first, second] = calls.map((count) => count());
  expect(Math.min(first!, second!)).toBeGreaterThan(5);
  expect(Math.abs(first! - second!)).toBeLessThanOrEqual(2);
});

test("409 is counted as conflict only when the scenario expected it, otherwise as error", async () => {
  const pair = (flag: boolean) => {
    let last: ReturnType<Scenario["next"]> | undefined;
    return plain((ctx, n) => {
      if (n % 2 === 0)
        return (last = {
          body: wagerBody({
            wallet: ctx.wallets[0]!,
            kind: "BET",
            amount: "1.00",
          }),
        });
      const original = last!.body;
      return {
        body: { ...original, money: { ...original.money, amount: "2.00" } },
        expectConflict: flag || undefined,
      };
    });
  };
  const expected = await stubbed();
  const a = await runPhase({
    scenario: pair(true),
    ctx: expected.ctx,
    warmupMs: 0,
    steadyMs: 400,
    cooldownMs: 0,
    load: closed(1),
  });
  expect([a.byKind.conflict > 0, a.byKind.error]).toEqual([true, 0]);
  const unexpected = await stubbed();
  const b = await runPhase({
    scenario: pair(false),
    ctx: unexpected.ctx,
    warmupMs: 0,
    steadyMs: 400,
    cooldownMs: 0,
    load: closed(1),
  });
  expect([b.byKind.conflict, b.byKind.error > 0]).toEqual([0, true]);
  // the conflicting request is not an effect: the ledger still matches the stub
  expect(
    expected.ctx.outcomes.expectedBalances(expected.ctx.initialBalances),
  ).toEqual(expected.stub.walletBalances());
});

test("a request that had to be refused never reaches the ledger, even when the system answers it with a success", async () => {
  const accepts = {
    submit: async () => ({
      status: 201,
      body: { transactionId: crypto.randomUUID(), idempotentReplay: false },
      headers: new Headers(),
    }),
  } as unknown as ApiClient; // a system with no idempotency check
  const ctx = newContext([accepts], 1);
  const scenario = plain((c, n) => {
    const original = wagerBody({
      wallet: c.wallets[0]!,
      kind: "BET",
      amount: "1.00",
      externalId: "same-key",
    });
    return n === 0
      ? { body: original }
      : {
          body: { ...original, money: { ...original.money, amount: "2.00" } },
          expectConflict: true,
        };
  });
  const offline = {
    ...scenario,
    async setup(c: LoadContext) {
      c.wallets.push({ id: "w", playerId: "p" });
      c.initialBalances.set("w", "10.00");
    },
  };
  const result = await runPhase({
    scenario: offline,
    ctx,
    warmupMs: 0,
    steadyMs: 200,
    cooldownMs: 0,
    load: closed(1),
  });
  expect(result.byKind.error).toBeGreaterThan(0); // the conflict that did not come
  expect(ctx.outcomes.expectedBalances(ctx.initialBalances).get("w")).toBe(
    "9.00",
  ); // the one effect of the key
});

test("a conflict that was expected and answered with a success counts as error", async () => {
  const { ctx } = await stubbed();
  const result = await runPhase({
    scenario: plain((c) => ({
      body: wagerBody({ wallet: c.wallets[0]!, kind: "BET", amount: "1.00" }),
      expectConflict: true,
    })),
    ctx,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: closed(2),
  });
  expect([
    result.byKind.ok,
    result.byKind.conflict,
    result.byKind.error > 0,
  ]).toEqual([0, 0, true]);
});

test("no ok responses does not divide by zero: error rate 1, throughput 0, percentiles NaN", async () => {
  const { ctx } = await stubbed({ failRate: 1 });
  const offline: Scenario = {
    ...plain(),
    async setup(c) {
      c.wallets.push({ id: "w", playerId: "p" });
      c.initialBalances.set("w", "1.00");
    },
  };
  const result = await runPhase({
    scenario: offline,
    ctx,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: closed(2),
  });
  expect([result.errorRate, result.throughputOk, result.byKind.ok]).toEqual([
    1, 0, 0,
  ]);
  for (const p of [result.p50, result.p95, result.p99, result.p999, result.max])
    expect(p).toBeNaN();
  expect(result.requests).toBeGreaterThan(0);
});

test("a server that is not there is an error with status 0, and the phase goes on to its end", async () => {
  const dead = newContext(
    [new ApiClient("http://127.0.0.1:1", { timeoutMs: 500 })],
    3,
  );
  const seen: number[] = [];
  const scenario: Scenario = {
    ...plain(),
    async setup(c) {
      c.wallets.push({ id: "w", playerId: "p" });
    },
    observe: (_c, _s, outcome) => void seen.push(outcome.status),
  };
  const result = await runPhase({
    scenario,
    ctx: dead,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: closed(2),
  });
  expect([result.byKind.error > 0, result.errorRate]).toEqual([true, 1]);
  expect(new Set(seen)).toEqual(new Set([0]));
});

test("a phase says what its errors were: the failure of a request that got no answer, the status nobody planned for, the refusal that was due and did not come", async () => {
  const dead = newContext(
    [new ApiClient("http://127.0.0.1:1", { timeoutMs: 500 })],
    3,
  );
  const offline: Scenario = {
    ...plain(),
    async setup(c) {
      c.wallets.push({ id: "w", playerId: "p" });
      c.initialBalances.set("w", "1.00");
    },
  };
  const noAnswer = await runPhase({
    scenario: offline,
    ctx: dead,
    warmupMs: 0,
    steadyMs: 200,
    cooldownMs: 0,
    load: closed(1),
  });
  expect(noAnswer.errors).toEqual({
    "sem resposta: ECONNREFUSED": noAnswer.byKind.error,
  }); // the code the runtime gives a refused connection

  const failing = await stubbed({ failRate: 1 });
  expect(
    (
      await runPhase({
        scenario: offline,
        ctx: failing.ctx,
        warmupMs: 0,
        steadyMs: 200,
        cooldownMs: 0,
        load: closed(1),
      })
    ).errors,
  ).toEqual({ "HTTP 500": expect.any(Number) });

  const { ctx } = await stubbed();
  const refusalDue = await runPhase({
    scenario: plain((c) => ({
      body: wagerBody({ wallet: c.wallets[0]!, kind: "BET", amount: "1.00" }),
      expectConflict: true,
    })),
    ctx,
    warmupMs: 0,
    steadyMs: 200,
    cooldownMs: 0,
    load: closed(1),
  });
  expect(refusalDue.errors).toEqual({
    "esperava 409, veio HTTP 201": refusalDue.byKind.error,
  });

  const fine = await stubbed();
  expect(
    (
      await runPhase({
        scenario: plain(),
        ctx: fine.ctx,
        warmupMs: 0,
        steadyMs: 200,
        cooldownMs: 0,
        load: closed(1),
      })
    ).errors,
  ).toEqual({});
});

test("the open phase measures from the intended instant and the closed one from the real start, and the rate is the rate asked", async () => {
  const open = await stubbed();
  await ready(open); // the wallet exists before the stall starts
  const o = await runPhase({
    scenario: { ...plain(), setup: async () => {} },
    ctx: open.ctx,
    warmupMs: 0,
    steadyMs: 1_000,
    cooldownMs: 0,
    load: { mode: "open", ratePerSec: 100 },
  });
  expect(o.mode).toBe("open");
  expect(o.requests).toBeGreaterThanOrEqual(95);
  expect(o.requests).toBeLessThanOrEqual(105);
  expect(o.p99).toBeGreaterThanOrEqual(400); // the requests meant for the stall waited for it
  const shut = await stubbed();
  await ready(shut);
  const c = await runPhase({
    scenario: { ...plain(), setup: async () => {} },
    ctx: shut.ctx,
    warmupMs: 0,
    steadyMs: 2_000,
    cooldownMs: 0,
    load: closed(1),
  });
  expect(c.p99).toBeLessThan(100); // one waited, and the others did not
});

test("an open phase says how late the generator itself was against its plan, and a closed phase has no plan to be late against", async () => {
  const onTime = await stubbed();
  await ready(onTime);
  const open = await runPhase({
    scenario: { ...plain(), setup: async () => {} },
    ctx: onTime.ctx,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: { mode: "open", ratePerSec: 50 },
  });
  expect(open.scheduleLagMs).toBeGreaterThanOrEqual(0);
  expect(open.scheduleLagMs).toBeLessThan(150);
  // a generator whose thread is taken for 300 ms sends everything planned for that time late
  const busy = await stubbed();
  await ready(busy);
  let blocked = false;
  const scenario = plain();
  const stalling = {
    ...scenario,
    setup: async () => {},
    next: (ctx: Parameters<typeof scenario.next>[0]) => {
      if (!blocked) {
        blocked = true;
        const until = performance.now() + 300;
        while (performance.now() < until); // the thread of the generator does nothing else meanwhile
      }
      return scenario.next(ctx);
    },
  };
  const late = await runPhase({
    scenario: stalling,
    ctx: busy.ctx,
    warmupMs: 0,
    steadyMs: 600,
    cooldownMs: 0,
    load: { mode: "open", ratePerSec: 50 },
  });
  expect(late.scheduleLagMs).toBeGreaterThanOrEqual(250);
  const c = await runPhase({
    scenario: { ...plain(), setup: async () => {} },
    ctx: onTime.ctx,
    warmupMs: 0,
    steadyMs: 200,
    cooldownMs: 0,
    load: closed(1),
  });
  expect(c.scheduleLagMs).toBeUndefined();
});

test("every request of the open phase gets its answer counted before the phase returns", async () => {
  const { stub, ctx } = await stubbed({ latencyMs: 150 });
  const result = await runPhase({
    scenario: plain(),
    ctx,
    warmupMs: 0,
    steadyMs: 300,
    cooldownMs: 0,
    load: { mode: "open", ratePerSec: 50 },
  });
  expect(result.requests).toBeGreaterThanOrEqual(13); // sent in 300 ms, answered up to 150 ms later
  expect(ctx.outcomes.expectedBalances(ctx.initialBalances)).toEqual(
    stub.walletBalances(),
  ); // none was left in flight
});

test("duplicate-burst records one effect per key, many keys and one hot key alike", async () => {
  for (const hotKey of [false, true]) {
    const { stub, api, ctx } = await stubbed();
    const result = await runPhase({
      scenario: duplicateBurst({ burst: 50, hotKey }),
      ctx,
      warmupMs: 0,
      steadyMs: 500,
      cooldownMs: 0,
      load: closed(4),
    });
    expect(ctx.outcomes.expectedBalances(ctx.initialBalances)).toEqual(
      stub.walletBalances(),
    );
    expect(await api.metric("idempotent_replays_total")).toBeGreaterThan(
      result.requests / 2,
    ); // most of it was replays
    if (hotKey)
      expect([...stub.walletBalances().values()]).toEqual(["999999.00"]); // one bet of 1.00, however many times it was sent
  }
});

test("many-wallets and mixed: the ledger of the client matches the balances of the system, reversals and replays included", async () => {
  for (const scenario of [manyWallets({ wallets: 30 }), mixed()]) {
    const { stub, ctx } = await stubbed();
    const result = await runPhase({
      scenario,
      ctx,
      warmupMs: 100,
      steadyMs: 700,
      cooldownMs: 100,
      load: closed(8),
    });
    expect(result.byKind.error).toBe(0);
    expect(result.byKind.ok).toBeGreaterThan(50);
    expect(ctx.outcomes.expectedBalances(ctx.initialBalances)).toEqual(
      stub.walletBalances(),
    );
  }
});
