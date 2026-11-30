// X-4: Postgres and SQS both go away, and come back in different orders (TEST-DESIGN section 7): the process stays alive, takes no
// unbounded work in memory, and works again by itself.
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
const orders = [
  ["PG first, then SQS", ["pg", "sqs"]],
  ["SQS first, then PG", ["sqs", "pg"]],
  ["both together", ["pg+sqs"]],
] as const;

for (const [name, order] of orders) {
  needs(
    "submit",
    "consumer",
    "outbox",
    "health",
  )(
    `X-4 both out, back ${name}: alive, and back by itself`,
    async () => {
      const { apis, sql, queues, cluster, proxies } = await suite();
      const { pg, sqs } = proxies!;
      const run = uuid();
      const w = await openWallet(apis[0]!, "100.00");
      expect(
        (await apis[0]!.submit(bet(w, "1.00", `x4-${run}-first`))).status,
      ).toBe(201);
      const pids = cluster.instances.map((i) => i.pid);

      pg.setMode("drop");
      sqs.setMode("drop");
      const queued = range(5).map((i) => `x4-${run}-q${i}`);
      // commands cannot be sent while SQS is gone: they are sent as soon as it is back, below
      const refused = await apis[1]!.submit(bet(w, "1.00", `x4-${run}-down`));
      expect(refused.status).toBe(503);
      await holdsFor(
        async () => {
          for (const api of apis)
            expect((await api.health("live")).status).toBe(200); // alive for as long as it lasts
        },
        { durationMs: 3_000, intervalMs: 500 },
      );

      const restore = async (what: string) => {
        if (what.includes("pg")) pg.setMode("forward");
        if (what.includes("sqs")) sqs.setMode("forward");
      };
      for (const step of order) {
        await restore(step);
        await Bun.sleep(2_000);
      }

      for (const api of apis)
        await pollUntil(
          async () => (await api.health("ready")).status === 200,
          {
            timeoutMs: 45_000,
            intervalMs: 500,
            description: "ready to come back by itself",
          },
        );
      await Promise.all(
        queued.map((id) =>
          sendWagerMessage(queues, wagerMessage(bet(w, "1.00", id))),
        ),
      );
      await waitForEmptyQueue(queues.commands, { timeoutMs: 60_000 });
      expect([200, 201]).toContain(
        (await apis[2]!.submit(bet(w, "1.00", `x4-${run}-down`))).status,
      ); // the one that was refused, now served
      expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("93.00")); // 100.00, the first bet, five commands and the retried one
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(7);
      expect((await queueDepth(queues.dlq)).visible).toBe(0);
      for (const [i, instance] of cluster.instances.entries())
        expect([instance.pid, instance.exited()]).toEqual([pids[i], null]);
      await assertWalletConsistent(sql, w.id);
    },
    240_000,
  );
}
