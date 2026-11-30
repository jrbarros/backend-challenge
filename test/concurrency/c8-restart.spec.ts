// C-8: the service restarts under load and ends consistent (TEST-DESIGN section 6). The expected balances come from what the test itself
// saw promised (OutcomeLedger), not from the system.
import { expect } from "bun:test";
import {
  range,
  type SubmitBody,
  uuid,
  wagerBody,
  wagerMessage,
} from "../support/builders";
import { needs } from "../support/caps";
import { expectedEventIds, pendingOutbox } from "../support/db-queries";
import { assertSystemConsistent } from "../support/invariants";
import { OutcomeLedger } from "../support/outcome-ledger";
import { pollUntil } from "../support/poll";
import {
  pollForAllEvents,
  queueDepth,
  sendWagerMessage,
} from "../support/sqs-harness";
import { openWallet, useSuite } from "./_setup";

const suite = useSuite();
const LOAD_MS = 20_000;

needs(
  "submit",
  "consumer",
  "outbox",
  "worker",
)(
  "C-8 restart under load ends consistent",
  async () => {
    const { apis, sql, queues, cluster } = await suite();
    const run = uuid();
    const initial = new Map<string, string>();
    const wallets = await Promise.all(
      range(30).map(async (i) => {
        const w = await openWallet(apis[i % 3]!, "1000.00");
        initial.set(w.id, "1000.00");
        return w;
      }),
    );

    const outcomes = new OutcomeLedger();
    const confirmed: { body: SubmitBody; transactionId: string }[] = []; // what HTTP promised, to ask again at the end
    const operation = (i: number) => {
      const w = wallets[i % wallets.length]!;
      const kind = Math.floor(i / wallets.length) % 2 === 0 ? "BET" : "WIN"; // each wallet alternates, and never runs dry
      const body = wagerBody({
        wallet: w,
        kind,
        amount: "1.00",
        externalId: `c8-${run}-${i}`,
      });
      return {
        body,
        kind,
        walletId: w.id,
        key: `${body.providerId}:${body.externalTransactionId}`,
      };
    };

    // A client that does not give up: a refused connection, a reset or a 503 mean "ask again" with the same key, here or at another instance.
    const viaHttp = async (i: number) => {
      const { body, kind, walletId, key } = operation(i);
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const res = await apis[(i + attempt) % apis.length]!.submit(body);
          if (res.status === 503) throw new Error("unavailable");
          outcomes.record({
            key,
            walletId,
            kind,
            amount: "1.00",
            status: res.status,
            transactionId: res.body?.transactionId,
            replay: res.body?.idempotentReplay,
          });
          if (res.status === 200 || res.status === 201)
            confirmed.push({ body, transactionId: res.body.transactionId });
          return;
        } catch {
          await Bun.sleep(100);
        }
      }
      throw new Error(`no answer for ${key} after 100 attempts`);
    };
    const viaSqs = async (i: number) => {
      const { body, kind, walletId, key } = operation(i);
      await sendWagerMessage(queues, wagerMessage(body));
      outcomes.record({
        key,
        walletId,
        kind,
        amount: "1.00",
        status: 202,
        queued: true,
      }); // the queue took it: it will be applied once
    };

    const pending = new Set<Promise<void>>();
    const start = performance.now();
    const load = (async () => {
      for (let i = 0; performance.now() - start < LOAD_MS; i++) {
        const p =
          (i + Math.floor(i / wallets.length)) % 2 === 0
            ? viaHttp(i)
            : viaSqs(i);
        pending.add(p);
        void p.finally(() => pending.delete(p));
        await Bun.sleep(25);
      }
    })();

    await Bun.sleep(5_000);
    const [first] = cluster.instances;
    expect((await first!.kill("SIGKILL")).signalCode).toBe("SIGKILL");
    await Bun.sleep(2_000);
    await first!.restart();
    await Bun.sleep(5_000);
    const exits = await Promise.all(
      cluster.instances.map((i) => i.kill("SIGTERM")),
    ); // a graceful stop of every instance
    expect(
      exits,
      cluster.instances
        .map((i) => i.logs().split("\n").slice(-12).join("\n"))
        .join("\n"),
    ).toEqual(cluster.instances.map(() => ({ exitCode: 0, signalCode: null })));
    await Promise.all(cluster.instances.map((i) => i.restart()));
    cluster.assertDistinctProcesses();
    await load;
    await Promise.all(pending); // every request got an answer in the end

    // quiescence: nothing left to consume, nothing left to publish
    await pollUntil(
      async () => {
        const d = await queueDepth(queues.commands);
        return d.visible + d.inFlight + d.delayed === 0;
      },
      {
        timeoutMs: 90_000,
        intervalMs: 200,
        description: "the commands queue to be drained",
      },
    );
    await pollUntil(async () => (await pendingOutbox(sql)) === 0, {
      timeoutMs: 60_000,
      intervalMs: 200,
      description: "the outbox to be published",
    });

    // every request that was promised has exactly one effect, and nothing else has
    const expected = outcomes.expectedBalances(initial);
    for (const [id, balance] of expected)
      expect((await apis[0]!.getWallet(id)).balance.amount).toBe(balance);
    await assertSystemConsistent(sql);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    const events = await expectedEventIds(sql);
    expect(
      new Set(
        (
          await pollForAllEvents(queues.events, events, { timeoutMs: 60_000 })
        ).map((e) => e.eventId),
      ),
    ).toEqual(new Set(events));

    // idempotency is not memory: after restarting everything, old requests get the stored answer and no new effect
    expect(confirmed.length).toBeGreaterThanOrEqual(20);
    for (const [k, old] of confirmed.slice(0, 20).entries()) {
      const again = await apis[k % apis.length]!.submit(old.body);
      expect([
        again.status,
        again.body.idempotentReplay,
        again.body.transactionId,
      ]).toEqual([200, true, old.transactionId]);
    }
    for (const [id, balance] of expected)
      expect((await apis[1]!.getWallet(id)).balance.amount).toBe(balance);
  },
  300_000,
);
