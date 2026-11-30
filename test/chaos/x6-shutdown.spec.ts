// X-6: shutdown (TEST-DESIGN section 7): SIGTERM with messages in flight exits 0 within the grace and loses nothing; with a handler that is
// stuck it exits 1 before the grace runs out (a process that cannot stop gracefully says so).
import { expect } from "bun:test";
import { money, range, uuid, wagerMessage } from "../support/builders";
import { needs } from "../support/caps";
import { startCluster } from "../support/cluster";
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

const GRACE_MS = 5_000;
const suite = useChaosSuite({ env: { SHUTDOWN_GRACE_MS: String(GRACE_MS) } });
const httpOnly = useChaosSuite({ instances: 1, rolesPerInstance: [["http"]] }); // the consumer of the second spec is started by it

needs("submit", "consumer")(
  "X-6 SIGTERM with messages in flight exits 0 within the grace and loses nothing",
  async () => {
    const { apis, sql, queues, cluster } = await suite();
    const run = uuid();
    const w = await openWallet(apis[0]!, "1000.00");
    await Promise.all(
      range(40).map((i) =>
        sendWagerMessage(
          queues,
          wagerMessage(bet(w, "1.00", `x6-${run}-${i}`)),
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

    const started = performance.now();
    expect(await cluster.instances[0]!.kill("SIGTERM")).toEqual({
      exitCode: 0,
      signalCode: null,
    });
    expect(performance.now() - started).toBeLessThan(GRACE_MS + 1_500);

    await waitForEmptyQueue(queues.commands, { timeoutMs: 90_000 }); // what it had in flight was committed and confirmed, or given back: the others finish it
    expect((await apis[1]!.getWallet(w.id)).balance).toEqual(money("960.00"));
    const debits = await entries(sql, w.id, "DEBIT");
    expect(debits).toHaveLength(40);
    expect(new Set(debits.map((e) => e.transaction_id)).size).toBe(40); // each exactly once
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    await assertWalletConsistent(sql, w.id);
  },
  180_000,
);

needs("consumer")(
  "X-6 SIGTERM with a stuck handler exits 1 before the grace runs out",
  async () => {
    const { apis, sql, queues, entry, env, proxies } = await httpOnly();
    const { pg, sqs } = proxies!;
    const w = await openWallet(apis[0]!, "100.00");
    // a grace of 3 s, and timeouts so long that only the shutdown can end a handler
    const consumer = await startCluster({
      n: 1,
      entry,
      env: {
        ...env,
        SHUTDOWN_GRACE_MS: "3000",
        HANDLER_TIMEOUT_MS: "60000",
        STATEMENT_TIMEOUT_MS: "60000",
      },
      rolesPerInstance: [["consumer"]],
      proxyPorts: [pg.port, sqs.port],
    });
    try {
      // a new connection through a blackhole ends by the connect timeout of two seconds, which is shorter than this grace: the consumer first works
      // once, so that the handler that goes stuck is stuck on a query of a connection it already has, which only the shutdown can end
      await sendWagerMessage(
        queues,
        wagerMessage(bet(w, "1.00", `x6-${uuid()}-warm`)),
      );
      await pollUntil(
        async () => (await entries(sql, w.id, "DEBIT")).length === 1,
        {
          timeoutMs: 20_000,
          intervalMs: 50,
          description: "the consumer to apply a message and hold a connection",
        },
      );
      pg.setMode("blackhole");
      await sendWagerMessage(
        queues,
        wagerMessage(bet(w, "1.00", `x6-${uuid()}-stuck`)),
      );
      await pollUntil(
        async () => (await queueDepth(queues.commands)).inFlight >= 1,
        {
          timeoutMs: 20_000,
          intervalMs: 100,
          description: "the message to be in flight",
        },
      );

      const started = performance.now();
      const exit = await consumer.instances[0]!.kill("SIGTERM");
      expect(exit).toEqual({ exitCode: 1, signalCode: null });
      expect(performance.now() - started).toBeLessThan(3_500);
    } finally {
      pg.setMode("forward");
      await consumer.stopAll();
    }
  },
  120_000,
);
