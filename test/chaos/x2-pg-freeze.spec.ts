// X-2: Postgres freezes (it accepts the connection and answers nothing, like docker pause) instead of going away (TEST-DESIGN section 7).
// No connection error ever comes: only the timeouts of the app can tell it, and the breaker has to open on them.
import { expect } from "bun:test";
import { money, uuid, wagerMessage } from "../support/builders";
import { needs } from "../support/caps";
import { entries } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import {
  queueDepth,
  sendWagerMessage,
  waitForEmptyQueue,
} from "../support/sqs-harness";
import { bet, openWallet } from "../concurrency/_setup";
import { useChaosSuite } from "./_chaos";

const suite = useChaosSuite();

needs("submit", "consumer", "metrics")(
  "X-2 PG frozen (blackhole): 503 within the statement timeout, breaker opens, no DLQ",
  async () => {
    const { apis, sql, queues, proxies } = await suite();
    const pg = proxies!.pg;
    const run = uuid();
    const w = await openWallet(apis[0]!, "100.00");

    pg.setMode("blackhole");
    const asked = bet(w, "1.00", `x2-${run}-http`);
    const started = performance.now();
    const r = await apis[0]!.submit(asked);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("1");
    expect(performance.now() - started).toBeLessThan(8_000); // STATEMENT_TIMEOUT_MS is 2 s, and a hung request is the failure this is about

    // the timeout of the handler is what trips the breaker: there was never a connection error
    await pollUntil(
      async () => (await apis[0]!.metric("circuit_breaker_open")) === 1,
      {
        timeoutMs: 15_000,
        intervalMs: 200,
        description: "the breaker to open on timeouts alone",
      },
    );
    await sendWagerMessage(
      queues,
      wagerMessage(bet(w, "1.00", `x2-${run}-sqs`)),
    ); // a command during the freeze
    await Bun.sleep(3_000);
    expect((await queueDepth(queues.dlq)).visible).toBe(0); // a freeze is nobody's fault, and not a reason to give up on the message
    expect(
      (await queueDepth(queues.commands)).visible +
        (await queueDepth(queues.commands)).inFlight,
    ).toBeGreaterThan(0);

    // released: the held bytes reach Postgres in order, the breaker closes and everything ends applied once
    pg.setMode("forward");
    await waitForEmptyQueue(queues.commands, { timeoutMs: 90_000 });
    const retried = await apis[1]!.submit(asked); // it may have been applied while it was held: then this is its replay
    expect([200, 201]).toContain(retried.status);
    expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("98.00"));
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(2);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    await pollUntil(
      async () => (await apis[0]!.metric("circuit_breaker_open")) === 0,
      {
        timeoutMs: 20_000,
        intervalMs: 200,
        description: "the breaker to close",
      },
    );
    await assertWalletConsistent(sql, w.id);
  },
  180_000,
);
