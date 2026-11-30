// X-3: SQS goes away for a while (10 s here, 60 s in production) while bets keep coming over HTTP (TEST-DESIGN section 7).
// Publishing is not on the request path: every bet is PROCESSED at the usual speed, the outbox grows, and it all goes out afterwards.
import { expect } from "bun:test";
import { money, range, uuid } from "../support/builders";
import { needs } from "../support/caps";
import { expectedEventIds, pendingOutbox } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import { pollForAllEvents } from "../support/sqs-harness";
import { bet, openWallet } from "../concurrency/_setup";
import { useChaosSuite } from "./_chaos";

const suite = useChaosSuite();
const p99 = (ms: number[]) =>
  [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.99) - 1]!;

needs(
  "submit",
  "outbox",
  "health",
  "metrics",
)(
  "X-3 SQS cut: every bet is PROCESSED, the outbox backlog and its lag grow, HTTP keeps its speed, and everything goes out afterwards",
  async () => {
    const { apis, sql, queues, proxies } = await suite();
    const sqs = proxies!.sqs;
    const run = uuid();
    const wallets = await Promise.all(
      range(10).map((i) => openWallet(apis[i % 3]!, "100.00")),
    );
    const calls = wallets.flatMap((w, wi) =>
      range(10).map((k) => ({
        api: apis[(wi + k) % 3]!,
        body: bet(w, "1.00", `x3-${run}-${wi}-${k}`),
      })),
    ); // 100 bets
    const timed = async (c: (typeof calls)[number]) => {
      const started = performance.now();
      const res = await c.api.submit(c.body);
      return { status: res.status, ms: performance.now() - started };
    };

    const before = await Promise.all(calls.slice(0, 30).map(timed)); // with SQS up: what "usual" is
    const cutAt = performance.now();
    sqs.setMode("drop");
    const during = await Promise.all(calls.slice(30).map(timed));
    expect([...before, ...during].filter((r) => r.status !== 201)).toEqual([]); // every bet is PROCESSED while SQS is gone
    expect(p99(during.map((r) => r.ms))).toBeLessThan(
      Math.max(3 * p99(before.map((r) => r.ms)), 1_000),
    ); // and not slower for it

    expect(await pendingOutbox(sql)).toBeGreaterThan(0); // the backlog grows
    await Bun.sleep(Math.max(0, 10_000 - (performance.now() - cutAt)));
    await pollUntil(
      async () =>
        Math.max(
          ...(await Promise.all(
            apis.map((a) => a.metric("outbox_lag_seconds")),
          )),
        ) > 1,
      {
        timeoutMs: 15_000,
        intervalMs: 500,
        description: "the outbox lag to rise",
      },
    );
    for (const api of apis) {
      expect((await api.health("live")).status).toBe(200);
      const ready = await api.health("ready");
      expect([ready.status, ready.body.checks["sqs:events"]]).toEqual([
        503,
        "down",
      ]);
    }

    sqs.setMode("forward"); // the whole outbox goes out, with the eventIds it was written with
    const expected = await expectedEventIds(sql);
    const received = await pollForAllEvents(queues.events, expected, {
      timeoutMs: 90_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(expected));
    await pollUntil(async () => (await pendingOutbox(sql)) === 0, {
      timeoutMs: 30_000,
      intervalMs: 200,
      description: "the outbox to be fully published",
    });
    for (const api of apis)
      await pollUntil(async () => (await api.health("ready")).status === 200, {
        timeoutMs: 30_000,
        intervalMs: 500,
        description: "ready to come back",
      });
    for (const w of wallets) {
      expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("90.00"));
      await assertWalletConsistent(sql, w.id);
    }
  },
  240_000,
);
