// X-1: Postgres goes away (the connections are cut and new ones refused) while the app works, and comes back (TEST-DESIGN section 7).
// The app is not restarted: it must answer 503 with Retry-After, open its breaker, keep the messages and take the work up again by itself.
import { expect } from "bun:test";
import { money, range, uuid, wagerMessage } from "../support/builders";
import { needs } from "../support/caps";
import { entries } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { holdsFor, pollUntil } from "../support/poll";
import {
  queueDepth,
  sendWagerMessage,
  waitForEmptyQueue,
} from "../support/sqs-harness";
import { bet, openWallet } from "../concurrency/_setup";
import { useChaosSuite } from "./_chaos";

const suite = useChaosSuite();
const balanceInDb = async (
  sql: { query: (t: string, p?: unknown[]) => Promise<any[]> },
  id: string,
) =>
  (await sql.query("select balance from wallets where id = $1", [id]))[0]
    .balance as string;

needs(
  "submit",
  "consumer",
  "health",
  "metrics",
)(
  "X-1 PG dropped: 503 with Retry-After, breaker opens, zero DLQ, exact recovery",
  async () => {
    const { apis, sql, queues, cluster, proxies } = await suite();
    const pg = proxies!.pg;
    const run = uuid();
    const w = await openWallet(apis[0]!, "100.00");
    const pids = cluster.instances.map((i) => i.pid);

    // 19 commands over SQS, each statement a little slow so the cut lands in the middle of the work; the 20th bet comes over HTTP, during the cut
    pg.setLatency(25);
    await Promise.all(
      range(19).map((i) =>
        sendWagerMessage(
          queues,
          wagerMessage(bet(w, "1.00", `x1-${run}-${i}`)),
        ),
      ),
    );
    await pollUntil(
      async () => (await entries(sql, w.id, "DEBIT")).length >= 3,
      {
        timeoutMs: 30_000,
        intervalMs: 50,
        description: "the consumers to be at work",
      },
    );
    pg.setMode("drop");
    const doneAtDrop = (await entries(sql, w.id, "DEBIT")).length;
    expect(doneAtDrop).toBeLessThan(19); // the cut really was in the middle

    const during = bet(w, "1.00", `x1-${run}-during`);
    for (const i of range(10)) {
      const r = await apis[i % 3]!.submit(during); // the same request again and again: 503 each time, never a 500
      expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
      await Bun.sleep(100);
    }
    for (const api of apis) {
      expect((await api.health("live")).status).toBe(200); // alive: an orchestrator must not restart it
      const ready = await api.health("ready");
      expect([ready.status, ready.body.checks.postgres]).toEqual([503, "down"]);
    }
    await pollUntil(
      async () => (await apis[0]!.metric("circuit_breaker_open")) === 1,
      {
        timeoutMs: 15_000,
        intervalMs: 200,
        description: "the breaker to open",
      },
    );

    // the consumers stop taking messages: the queue keeps them, nothing goes to the dlq, the balance does not move
    const frozen = await balanceInDb(sql, w.id);
    await holdsFor(
      async () => {
        expect((await queueDepth(queues.dlq)).visible).toBe(0);
        const d = await queueDepth(queues.commands);
        expect(d.visible + d.inFlight).toBeGreaterThan(0);
        for (const api of apis)
          expect((await api.health("live")).status).toBe(200);
        expect(await balanceInDb(sql, w.id)).toBe(frozen);
      },
      { durationMs: 3_000, intervalMs: 500 },
    );

    // back: everything is processed once, with no restart
    pg.setMode("forward");
    pg.setLatency(0);
    await waitForEmptyQueue(queues.commands, { timeoutMs: 90_000 });
    const retried = await apis[1]!.submit(during);
    expect([200, 201]).toContain(retried.status);
    expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("80.00")); // 100.00 and twenty bets of 1.00
    const debits = await entries(sql, w.id, "DEBIT");
    expect(debits).toHaveLength(20);
    expect(new Set(debits.map((e) => e.transaction_id)).size).toBe(20);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    await pollUntil(
      async () => (await apis[0]!.metric("circuit_breaker_open")) === 0,
      {
        timeoutMs: 20_000,
        intervalMs: 200,
        description: "the breaker to close again",
      },
    );
    for (const [i, instance] of cluster.instances.entries())
      expect([instance.pid, instance.exited()]).toEqual([pids[i], null]); // not restarted by anyone
    await assertWalletConsistent(sql, w.id);
  },
  240_000,
);
