// C-5: a consumer killed after the commit and before the ack: one effect, no message lost (TEST-DESIGN section 6).
import { expect } from "bun:test";
import { ApiClient } from "../support/api-client";
import { money, uuid, wagerMessage } from "../support/builders";
import { hasCapability, needs } from "../support/caps";
import { type Cluster, startCluster } from "../support/cluster";
import { entries, inboxRows } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import { queueDepth, sendWagerMessage } from "../support/sqs-harness";
import { bet, openWallet, useSuite } from "./_setup";

// An instance that only serves HTTP: the consumers of this spec are started by it, so the one that crashes is the only one that reads the queue.
const suite = useSuite({ instances: 1, rolesPerInstance: [["http"]] });

needs("consumer", "fault-hooks")(
  "C-5 worker killed after commit and before ack: one effect, no loss",
  async () => {
    const { apis, sql, queues, entry, env } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const msg = wagerMessage(bet(w, "25.00", `c5-${uuid()}`));
    const started: Cluster[] = [];
    try {
      const crashing = await startCluster({
        n: 1,
        entry,
        env: { ...env, FAULT_INJECTION: "crash_after_commit_before_ack" },
        rolesPerInstance: [["consumer"]],
      });
      started.push(crashing);
      await sendWagerMessage(queues, msg);
      const exit = await pollUntil(() => crashing.instances[0]!.exited(), {
        timeoutMs: 20_000,
        intervalMs: 50,
        description: "the instance to die after the commit",
      });
      expect(exit.signalCode).toBe("SIGKILL");
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1); // it died after the commit, not before

      // the message comes back when its visibility runs out; a second instance, without the fault, takes it as a replay
      const healthy = await startCluster({
        n: 1,
        entry,
        env,
        rolesPerInstance: [["consumer"]],
      });
      started.push(healthy);
      await pollUntil(
        async () => {
          const d = await queueDepth(queues.commands);
          return d.visible + d.inFlight === 0;
        },
        {
          timeoutMs: 40_000,
          intervalMs: 200,
          description: "the message to be deleted",
        },
      );

      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
      expect(await inboxRows(sql, msg.messageId)).toHaveLength(1);
      expect((await queueDepth(queues.dlq)).visible).toBe(0);
      expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("975.00"));
      if (hasCapability("metrics"))
        expect(
          await new ApiClient(healthy.instances[0]!.baseUrl).metric(
            "idempotent_replays_total",
          ),
        ).toBeGreaterThanOrEqual(1);
      await assertWalletConsistent(sql, w.id);
    } finally {
      for (const cluster of started) await cluster.stopAll();
    }
  },
  90_000,
);
