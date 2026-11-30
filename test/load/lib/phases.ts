// A phase of the load test: one scenario, one way of loading it, a warm-up, a steady window that is measured and a cool-down. Every request
// reaches the ledger of the client, because every effect counts for the reconciliation; only the steady window reaches the numbers.
import type { ApiClient } from "../../support/api-client";
import type { SubmitBody } from "../../support/builders";
import { OutcomeLedger } from "../../support/outcome-ledger";
import { runClosedLoop, runOpenLoop } from "./loops";
import { classify, type Outcome } from "./outcome";
import { PhaseRecorder, settle, type Summary } from "./recorder";
import type { Unsettled } from "./settle";

export interface LoadContext {
  apis: ApiClient[];
  rng: () => number;
  outcomes: OutcomeLedger;
  wallets: { id: string; playerId: string }[];
  initialBalances: Map<string, string>; // the balance each wallet had when the scenario opened it: what the reconciliation starts from
  unsettled: Map<string, Unsettled>; // by key: the requests whose last answer said nothing definitive, to be asked again before the reconciliation
}
export interface Sent {
  body: SubmitBody;
  key: string;
  expectConflict: boolean;
}
export interface Scenario {
  name: string;
  mode: "open" | "closed";
  setup(ctx: LoadContext): Promise<void>;
  next(ctx: LoadContext): {
    body: SubmitBody;
    key?: string;
    expectConflict?: boolean;
    refKind?: string;
  };
  observe?(ctx: LoadContext, sent: Sent, outcome: Outcome): void; // what came back, for a scenario that builds on it (a reversal needs a confirmed BET)
}
// `scheduleLagMs`: in an open phase, the most the generator itself was late against its plan. The latency of an open phase is counted from the
// planned instant, so a generator that cannot keep up puts its own delay into every percentile; a closed phase has no plan.
export type PhaseResult = {
  name: string;
  mode: "open" | "closed";
  durationMs: number;
  scheduleLagMs?: number;
} & Summary;

export const defaultKey = (b: {
  providerId: string;
  externalTransactionId: string;
}) => `${b.providerId}:${b.externalTransactionId}`;

// mulberry32: the choices of a run follow a seed, so a run can be told again.
export function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const newContext = (apis: ApiClient[], seed = 1): LoadContext => ({
  apis,
  rng: seededRng(seed),
  outcomes: new OutcomeLedger(),
  wallets: [],
  initialBalances: new Map(),
  unsettled: new Map(),
});

export async function runPhase(o: {
  scenario: Scenario;
  ctx: LoadContext;
  warmupMs: number;
  steadyMs: number;
  cooldownMs: number;
  load:
    | { mode: "open"; ratePerSec: number }
    | { mode: "closed"; concurrency: number };
}): Promise<PhaseResult> {
  const { scenario, ctx } = o;
  await scenario.setup(ctx);
  const recorder = new PhaseRecorder();
  const begin = performance.now();
  const steadyFrom = begin + o.warmupMs;
  const steadyTo = steadyFrom + o.steadyMs;
  let sentCount = 0;

  // `startedAt` is the instant the request was meant to start (open) or did start (closed): the steady window is cut on it.
  const one = async (startedAt: number): Promise<void> => {
    const {
      body,
      key = defaultKey(body),
      expectConflict = false,
      refKind,
    } = scenario.next(ctx);
    const api = ctx.apis[sentCount++ % ctx.apis.length]!;
    let outcome: Outcome;
    let answer: string; // what came back, in a few words: an error is reported as this
    try {
      const res = await api.submit(body, { key });
      outcome = classify(res.status, res.body);
      const code = (res.body as { errorCode?: unknown } | undefined)?.errorCode;
      answer = `HTTP ${res.status}${typeof code === "string" ? ` ${code}` : ""}`;
    } catch (error) {
      outcome = { kind: "error", status: 0 }; // refused, reset, timed out
      const code = (error as { code?: unknown }).code;
      answer = `sem resposta: ${typeof code === "string" ? code : (error as Error).name}`;
    }
    const finishedAt = performance.now();
    // A request that had to be refused is not an effect and is not recorded: the effect belongs to the request it contradicts. The same goes for
    // a 409 nobody expected: it is an error of the report, and the key keeps the effect of its first request.
    if (!expectConflict && outcome.status !== 409) {
      ctx.outcomes.record({
        key,
        walletId: body.walletId,
        kind: body.kind,
        refKind,
        amount: body.money.amount,
        status: outcome.status,
        transactionId: outcome.transactionId,
        replay: outcome.replay,
      });
      // a 503 and a connection that died do not say whether the transaction was stored; any other answer settles the key
      if (outcome.status === 503 || outcome.status === 0)
        ctx.unsettled.set(key, { body, key, refKind });
      else ctx.unsettled.delete(key);
    }
    scenario.observe?.(ctx, { body, key, expectConflict }, outcome);
    if (startedAt >= steadyFrom && startedAt < steadyTo)
      recorder.record(
        settle(outcome, expectConflict),
        finishedAt - startedAt,
        expectConflict ? `esperava 409, veio ${answer}` : answer,
      );
  };

  const durationMs = o.warmupMs + o.steadyMs + o.cooldownMs;
  if (o.load.mode === "open") {
    const pending = new Set<Promise<void>>();
    const loop = await runOpenLoop({
      ratePerSec: o.load.ratePerSec,
      durationMs,
      send: (intendedAt) => {
        const p = one(intendedAt);
        pending.add(p);
        void p.then(
          () => pending.delete(p),
          () => pending.delete(p),
        );
        return p;
      },
    });
    await Promise.allSettled(pending); // the loop does not wait for answers; the phase does
    return {
      name: scenario.name,
      mode: o.load.mode,
      durationMs: o.steadyMs,
      scheduleLagMs: loop.maxScheduleLagMs,
      ...recorder.summary(o.steadyMs),
    };
  } else {
    await runClosedLoop({
      concurrency: o.load.concurrency,
      durationMs,
      send: () => one(performance.now()),
    });
  }
  return {
    name: scenario.name,
    mode: o.load.mode,
    durationMs: o.steadyMs,
    ...recorder.summary(o.steadyMs),
  };
}
