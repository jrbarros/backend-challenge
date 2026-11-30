// X-7: the TTL of a pending transaction after an outage (TEST-DESIGN section 7). A REFUND waits for its BET; the BET waits in the queue while
// Postgres is gone for longer than the TTL. When Postgres is back the REFUND must be PROCESSED, never REJECTED: the time the app was blind
// does not count against the reference (the grace, RECOVERY_GRACE_MS).
import { expect } from "bun:test";
import { money, uuid, wagerMessage } from "../support/builders";
import { needs } from "../support/caps";
import { entries } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import { sendWagerMessage } from "../support/sqs-harness";
import { bet, openWallet, refundOf } from "../concurrency/_setup";
import { useChaosSuite } from "./_chaos";

const TTL_MS = 3_000;
const suite = useChaosSuite({
  env: { PENDING_TTL_MS: String(TTL_MS), PENDING_BACKOFF_BASE_MS: "500" },
});

needs("submit", "consumer", "worker")(
  "X-7 a pending REFUND whose BET waited out an outage in the queue is PROCESSED, not REJECTED",
  async () => {
    const { apis, sql, queues, proxies } = await suite();
    const pg = proxies!.pg;
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refund = await apis[0]!.submit(refundOf(betBody)); // its BET is not there yet
    expect(refund.status).toBe(202);

    pg.setMode("drop");
    await sendWagerMessage(queues, wagerMessage(betBody)); // the reference arrives, but nobody can write it
    await Bun.sleep(2 * TTL_MS); // the outage outlasts the TTL by far

    pg.setMode("forward");
    const seen: string[] = [];
    await pollUntil(
      async () => {
        const { status } = await apis[1]!.getTransaction(
          refund.body.transactionId,
        ); // while the breaker is open this is a 503 and it is asked again
        seen.push(status);
        return status === "PROCESSED";
      },
      {
        timeoutMs: 60_000,
        intervalMs: 200,
        description: "the refund to be resolved after the outage",
      },
    );
    expect(seen).not.toContain("REJECTED"); // at no moment, not even for a look

    expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("1000.00")); // 1000 - 25 + 25
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2); // the opening and the refund
    await assertWalletConsistent(sql, w.id);
  },
  180_000,
);
