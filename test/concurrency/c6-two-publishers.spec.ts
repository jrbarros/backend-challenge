// C-6: two publishers on the same outbox lose nothing, keep the order per wallet, and publish nothing that is not committed.
import { expect } from "bun:test";
import { Client } from "pg";
import { groupBy, range, uuid } from "../support/builders";
import { needs } from "../support/caps";
import { type Cluster, startCluster } from "../support/cluster";
import { expectedEventIds, pendingOutbox } from "../support/db-queries";
import { holdsFor, pollUntil } from "../support/poll";
import {
  firstDeliveries,
  pollForAllEvents,
  queueDepth,
} from "../support/sqs-harness";
import { bet, openWallet, useSuite } from "./_setup";

// The publishers of the first spec are started by it, one of them with the fault; the suite only serves HTTP.
// A short lease: the batch the killed publisher left behind is claimed again after it, and 30 s would make the spec slow.
const withHttp = useSuite({
  instances: 1,
  rolesPerInstance: [["http"]],
  env: { OUTBOX_LEASE_MS: "2000" },
});
const withPublisher = useSuite({
  instances: 1,
  rolesPerInstance: [["publisher"]],
});

needs("submit", "outbox", "fault-hooks")(
  "C-6 two publishers on one outbox lose nothing and keep per-wallet order",
  async () => {
    const { apis, sql, queues, entry, env } = await withHttp();
    const started: Cluster[] = [];
    try {
      const crashing = await startCluster({
        n: 1,
        entry,
        env: { ...env, FAULT_INJECTION: "crash_after_send_before_mark" },
        rolesPerInstance: [["publisher"]],
      });
      const healthy = await startCluster({
        n: 1,
        entry,
        env,
        rolesPerInstance: [["publisher"]],
      });
      started.push(crashing, healthy);

      const run = uuid();
      const wallets = await Promise.all(
        range(20).map(() => openWallet(apis[0]!, "100.00")),
      );
      // The ten bets of a wallet one after the other, the twenty wallets side by side. Two hundred connections opened at once to one process
      // overflow its accept queue (128 on macOS) as soon as it is a few milliseconds slow, and the kernel refuses the rest: nothing of the outbox.
      const perWallet = await Promise.all(
        wallets.map(async (w, wi) => {
          const answers: Awaited<
            ReturnType<(typeof apis)[number]["submit"]>
          >[] = [];
          for (const k of range(10))
            answers.push(
              await apis[0]!.submit(bet(w, "1.00", `c6-${run}-${wi}-${k}`)),
            );
          return answers;
        }),
      );
      const responses = perWallet.flat();
      expect(responses).toHaveLength(200);
      expect(responses.filter((r) => r.status !== 201)).toEqual([]); // 200 BETs over 20 wallets

      // the fault really happened: one publisher died by SIGKILL after it sent a batch and before it marked it
      const exit = await pollUntil(() => crashing.instances[0]!.exited(), {
        timeoutMs: 30_000,
        intervalMs: 100,
        description: "a publisher to be killed mid-batch",
      });
      expect(exit.signalCode).toBe("SIGKILL");

      const expected = await expectedEventIds(sql);
      const received = await pollForAllEvents(queues.events, expected, {
        timeoutMs: 60_000,
      }); // duplicates are allowed, and kept here
      expect(new Set(received.map((e) => e.eventId))).toEqual(
        new Set(expected),
      ); // nothing lost, nothing that was not written
      for (const [, events] of groupBy(
        firstDeliveries(received).filter(
          (e) => e.eventType === "WalletBalanceChanged",
        ),
        (e) => e.aggregateId,
      )) {
        const versions = events.map((e) => e.data.walletVersion as number);
        expect(versions).toEqual([...versions].sort((a, b) => a - b)); // the first delivery of each event follows the order of the wallet
        expect(new Set(versions).size).toBe(versions.length);
      }
      await pollUntil(async () => (await pendingOutbox(sql)) === 0, {
        timeoutMs: 30_000,
        intervalMs: 200,
        description: "the outbox to be fully published",
      });
    } finally {
      for (const cluster of started) await cluster.stopAll();
    }
  },
  180_000,
);

needs("outbox")(
  "C-6 nothing is published before the financial commit",
  async () => {
    const { db, queues } = await withPublisher();
    const eventId = uuid();
    const envelope = {
      eventId,
      eventType: "WalletBalanceChanged",
      aggregateId: uuid(),
      correlationId: uuid(),
      occurredAt: new Date().toISOString(),
      version: 1,
      data: { walletVersion: 1 },
    };
    const writer = new Client({ connectionString: db.url });
    await writer.connect();
    try {
      await writer.query("begin");
      await writer.query(
        "insert into outbox_messages(id, aggregate_id, event_type, payload) values ($1, $2, $3, $4)",
        [
          eventId,
          envelope.aggregateId,
          envelope.eventType,
          JSON.stringify(envelope),
        ],
      );
      // the row exists for its own transaction only: the publisher, polling all the while, must not see it
      await holdsFor(
        async () => {
          const depth = await queueDepth(queues.events);
          expect(depth.visible + depth.inFlight + depth.delayed).toBe(0);
        },
        { durationMs: 2_000, intervalMs: 200 },
      );
      await writer.query("commit");
    } finally {
      await writer.end();
    }
    const received = await pollForAllEvents(queues.events, [eventId], {
      timeoutMs: 15_000,
    }); // and once it is committed it goes out
    expect(received.map((e) => e.eventId)).toContain(eventId);
  },
  60_000,
);
