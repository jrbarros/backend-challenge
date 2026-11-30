// E2: with SQS hung (connections accepted and never answered) the publishers are stuck inside their sends, and still no database connection of
// the app sits `idle in transaction` and HTTP answers as always. A claim is a statement of its own and a lease is a row; nothing is a transaction
// held open around a network call. After the queue comes back everything is published.
import { expect } from "bun:test";
import { range, uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { expectedEventIds, pendingOutbox } from "../../support/db-queries";
import { holdsFor, pollUntil } from "../../support/poll";
import { pollForAllEvents } from "../../support/sqs-harness";
import { bet, openWallet, useSuite } from "../../concurrency/_setup";

const suite = useSuite({
  instances: 1,
  proxies: true,
  rolesPerInstance: [["http", "publisher"]],
  env: { OUTBOX_LEASE_MS: "2000", IDLE_IN_TRANSACTION_TIMEOUT_MS: "60000" },
});

needs("outbox", "submit")(
  "with SQS hung, 30 BETs are 201 and fast, no connection stays idle in transaction for five seconds, the outbox grows, and everything is published when SQS is back",
  async () => {
    const { apis, sql, proxies, queues } = await suite();
    const run = uuid();
    const wallets = await Promise.all(
      range(5).map(() => openWallet(apis[0]!, "1000.00")),
    );
    proxies!.sqs.setMode("blackhole");
    const before = await pendingOutbox(sql);
    try {
      const sampler = holdsFor(
        async () => {
          // Between two statements of any transaction the backend is, for a moment, `idle in transaction`: that is how a transaction waits for its
          // client. What must not exist is one that stays so, as a transaction held open around a send that hangs would: more than half a second.
          const [row] = await sql.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'idle in transaction' and now() - state_change > interval '500 milliseconds'`,
          );
          expect(row!.n).toBe(0);
        },
        { durationMs: 5_000, intervalMs: 200 },
      );
      const answers: { status: number; ms: number }[] = [];
      for (const i of range(30)) {
        const started = performance.now();
        const res = await apis[0]!.submit(
          bet(wallets[i % wallets.length]!, "1.00", `hung-${run}-${i}`),
        );
        answers.push({ status: res.status, ms: performance.now() - started });
        await Bun.sleep(100);
      }
      await sampler;
      expect(answers.filter((a) => a.status !== 201)).toEqual([]);
      expect(Math.max(...answers.map((a) => a.ms))).toBeLessThan(1_000);
      expect(await pendingOutbox(sql)).toBeGreaterThan(before + 30); // two events per BET were written, and none can leave
    } finally {
      proxies!.sqs.setMode("forward");
    }
    const expected = await expectedEventIds(sql);
    const received = await pollForAllEvents(queues.events, expected, {
      timeoutMs: 60_000,
    });
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(expected));
    await pollUntil(async () => (await pendingOutbox(sql)) === 0, {
      timeoutMs: 30_000,
      intervalMs: 200,
      description: "the outbox to be fully published",
    });
  },
);
