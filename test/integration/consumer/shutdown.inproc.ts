// A *.inproc.ts file: it runs apps with the consumer role in the test process, so `bun run test:inproc` runs it, in a process of its own (see _app.ts).
// A consumer that is told to stop (plan 5, task 6): it receives nothing more, finishes what it has begun, and gives back at once what it
// received and did not begin, so that the instance that stays applies it without waiting for a visibility timeout.
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import { holdRowLock } from "../../support/sql";
import { queueDepth, waitForEmptyQueue } from "../../support/sqs-harness";
import { bet, debits, send, useConsumer, wallet } from "./_app";
import { openWallet, useSuite } from "../../concurrency/_setup";
import { startedShutdowns } from "./_logs";

const boot = useConsumer();
const processes = useSuite({
  instances: 1,
  rolesPerInstance: [["http", "consumer"]],
  env: { SHUTDOWN_GRACE_MS: "6000" },
});

needs("consumer")(
  "stop waits for the message in flight, which is committed and deleted; what was received and not started is given back at once, and the other instance applies it in order",
  async () => {
    const first = await boot({}, { start: false });
    const w = await wallet(first.app);
    const amounts = ["1.01", "1.02", "1.03", "1.04", "1.05"];
    const hold = await holdRowLock(first.url, "wallets", w.id);
    for (const amount of amounts) await send(first.queues, bet(w, amount)); // all in the queue before the consumer starts: one batch of one group
    first.app.start();
    await pollUntil(
      async () => (await queueDepth(first.queues.commands)).inFlight === 5,
      {
        timeoutMs: 15_000,
        intervalMs: 50,
        description: "the five messages to be received in one batch",
      },
    );
    await pollUntil(
      async () =>
        (
          await first.owner.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          )
        )[0]!.n > 0,
      {
        timeoutMs: 5_000,
        intervalMs: 20,
        description: "the first handler to wait for the lock",
      },
    );

    let stopped = false;
    const stopping = first.app.services
      .consumer!.stop()
      .then(() => (stopped = true));
    await Bun.sleep(400);
    expect(stopped).toBe(false); // the handler in flight is waited for
    await hold.release();
    await stopping;
    expect(await debits(first.owner, w.id)).toEqual(["1.01"]); // committed, and deleted: the message is not in the queue to be applied again
    await pollUntil(
      async () => {
        const d = await queueDepth(first.queues.commands);
        return d.inFlight === 0 && d.visible === 4;
      },
      {
        timeoutMs: 5_000,
        intervalMs: 50,
        description:
          "the four messages that were not started to be visible again",
      },
    ); // at once, not after the visibility timeout of five seconds

    const second = await boot({}, { queues: first.queues });
    await waitForEmptyQueue(first.queues.commands, { timeoutMs: 30_000 });
    expect(await debits(second.owner, w.id)).toEqual(amounts);
  },
);

needs("consumer")(
  "a stopped consumer receives nothing more: a message sent after stop stays in the queue untouched until another instance takes it",
  async () => {
    const first = await boot();
    const w = await wallet(first.app);
    await first.app.services.consumer!.stop();
    await send(first.queues, bet(w, "2.02"));
    await Bun.sleep(1_800);
    const depth = await queueDepth(first.queues.commands);
    expect([
      depth.visible,
      depth.inFlight,
      (await debits(first.owner, w.id)).length,
    ]).toEqual([1, 0, 0]);
    await boot({}, { queues: first.queues });
    await waitForEmptyQueue(first.queues.commands, { timeoutMs: 20_000 });
    expect(await debits(first.owner, w.id)).toEqual(["2.02"]);
  },
);

needs("consumer")(
  "SIGTERM to a process: the message in flight is finished, a second SIGTERM is ignored, and it exits 0 inside the grace after one shutdown",
  async () => {
    const { apis, cluster, queues, sql } = await processes();
    const w = await openWallet(apis[0]!, "100.00");
    await send(queues, bet(w, "3.03"));
    await pollUntil(async () => (await debits(sql, w.id)).length === 1, {
      timeoutMs: 20_000,
      intervalMs: 50,
      description: "the consumer to apply a message",
    });
    const instance = cluster.instances[0]!;
    const started = performance.now();
    process.kill(instance.pid, "SIGTERM");
    process.kill(instance.pid, "SIGTERM"); // the second one must change nothing
    const exit = await instance.kill("SIGTERM"); // a third, and the wait for the exit
    expect(exit).toEqual({ exitCode: 0, signalCode: null });
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(startedShutdowns(instance.logs())).toBe(1);
  },
);
