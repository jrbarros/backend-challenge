// I-8.3: the deadline of a pending transaction, end to end and by the schedule alone (TEST-DESIGN section 5). A ROLLBACK waits for a REFUND that
// waits for a BET that never comes. Each one expires by time: the ROLLBACK first, while its reference is there and still waiting itself
// (REFERENCE_NOT_READY), and then the REFUND, whose reference never existed (REFERENCE_NOT_FOUND). The BET that arrives afterwards reopens nothing.
import { expect } from "bun:test";
import { money, uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { eventsForTransaction } from "../../support/db-queries";
import { assertWalletConsistent } from "../../support/invariants";
import { holdsFor, pollUntil } from "../../support/poll";
import {
  bet,
  openWallet,
  refundOf,
  rollbackOf,
  useSuite,
} from "../../concurrency/_setup";

// A TTL of 3 s and a look at least every half second (the backoff capped at its base), so each deadline is met by a look within the second that
// follows it. The REFUND is submitted 2 s after the ROLLBACK, so its own deadline is 2 s after the ROLLBACK's: when the ROLLBACK is judged, the
// REFUND is a reference that exists and has not finished. With a backoff that grows, the look of the ROLLBACK after its deadline could come after
// the REFUND was rejected, which wakes the ROLLBACK and makes it REFERENCE_NOT_PROCESSED: a different rule, and not the one this is about.
const suite = useSuite({
  instances: 2,
  env: {
    PENDING_TTL_MS: "3000",
    PENDING_BACKOFF_BASE_MS: "500",
    PENDING_BACKOFF_CAP_MS: "500",
  },
});

needs("worker")(
  "I-8.3 a pending chain expires link by link: the ROLLBACK as REFERENCE_NOT_READY, its REFUND as REFERENCE_NOT_FOUND, and the late BET reopens nothing",
  async () => {
    const { apis, sql } = await suite();
    const [a, b] = [apis[0]!, apis[1]!];
    const w = await openWallet(a, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refundBody = refundOf(betBody);
    const rollback = await a.submit(rollbackOf(refundBody));
    await Bun.sleep(2_000);
    const refund = await b.submit(refundBody);
    expect([rollback.status, refund.status]).toEqual([202, 202]);

    const rejectedWith = async (id: string, what: string) => {
      await pollUntil(
        async () => (await b.getTransaction(id)).status === "REJECTED",
        {
          timeoutMs: 20_000,
          intervalMs: 100,
          description: `${what} to expire`,
        },
      );
      return (await b.getTransaction(id)).failureCode as string;
    };
    expect(
      await rejectedWith(rollback.body.transactionId, "the rollback"),
    ).toBe("REFERENCE_NOT_READY"); // its reference was there, and waiting itself
    expect(await rejectedWith(refund.body.transactionId, "the refund")).toBe(
      "REFERENCE_NOT_FOUND",
    ); // its reference never came
    for (const t of [rollback, refund])
      expect(
        await eventsForTransaction(
          sql,
          "WagerTransactionRejected",
          t.body.transactionId,
        ),
      ).toHaveLength(1);
    expect((await a.getWallet(w.id)).balance).toEqual(money("1000.00"));
    // the requests that were answered 202 are answered, sent again, with the rejection the worker stored (I-7.1: a 422 and its replay)
    for (const [first, body, code] of [
      [rollback, rollbackOf(refundBody), "REFERENCE_NOT_READY"],
      [refund, refundBody, "REFERENCE_NOT_FOUND"],
    ] as const) {
      const replay = await a.submit(body);
      expect(replay.status).toBe(422);
      expect(replay.body).toMatchObject({
        transactionId: first.body.transactionId,
        status: "REJECTED",
        failureCode: code,
        balance: money("1000.00"),
        idempotentReplay: true,
      });
    }

    expect((await a.submit(betBody)).status).toBe(201); // the reference, too late
    await holdsFor(
      async () => {
        for (const t of [rollback, refund])
          expect((await b.getTransaction(t.body.transactionId)).status).toBe(
            "REJECTED",
          );
      },
      { durationMs: 2_000, intervalMs: 250 },
    );
    expect((await a.getWallet(w.id)).balance).toEqual(money("975.00")); // the bet, and no reversal of it
    await assertWalletConsistent(sql, w.id);
  },
  90_000,
);
