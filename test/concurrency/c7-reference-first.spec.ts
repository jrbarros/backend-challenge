// C-7: a REFUND or ROLLBACK that arrives before the transaction it refers to (spec section 7.1), and the reversal rules (section 7).
import { expect } from "bun:test";
import { money, range, uuid, wagerBody } from "../support/builders";
import { needs } from "../support/caps";
import { entries, eventsForTransaction } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { holdsFor, pollUntil } from "../support/poll";
import { bet, openWallet, refundOf, rollbackOf, useSuite } from "./_setup";

// A 30 s backoff: whatever resolves a pending transaction within seconds is the wake-up, not the schedule.
const suite = useSuite({ env: { PENDING_BACKOFF_BASE_MS: "30000" } });
// For the expiry: a TTL of 3 s, and a short backoff so the worker looks at the transaction soon after it has expired.
const shortTtl = useSuite({
  instances: 2,
  env: { PENDING_TTL_MS: "3000", PENDING_BACKOFF_BASE_MS: "500" },
});

const statusOf = async (
  api: { getTransaction(id: string): Promise<any> },
  id: string,
) => (await api.getTransaction(id)).status as string;

needs("submit", "worker")(
  "C-7 REFUND before its BET resolves by itself within seconds",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refund = await apis[0]!.submit(refundOf(betBody)); // its BET does not exist yet
    expect(refund.status).toBe(202);
    expect(refund.body.status).toBe("PENDING_REFERENCE");
    expect(
      await eventsForTransaction(
        sql,
        "WagerTransactionPendingReference",
        refund.body.transactionId,
      ),
    ).toHaveLength(1);

    expect((await apis[1]!.submit(betBody)).status).toBe(201);
    await pollUntil(
      async () =>
        (await statusOf(apis[2]!, refund.body.transactionId)) === "PROCESSED",
      {
        timeoutMs: 8_000,
        intervalMs: 100,
        description:
          "the refund to be resolved by the wake-up, with a 30 s backoff",
      },
    );
    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("1000.00")); // 1000 - 25 + 25
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2); // the opening and the refund
    expect(
      await eventsForTransaction(
        sql,
        "WagerTransactionPendingReference",
        refund.body.transactionId,
      ),
    ).toHaveLength(1); // still one: it is not repeated at each look
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit", "worker")(
  "C-7 chain delivered backwards resolves link by link",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refundBody = refundOf(betBody);
    const rollbackBody = rollbackOf(refundBody); // reverses the refund
    const rollback = await apis[0]!.submit(rollbackBody); // ROLLBACK -> REFUND -> BET
    const refund = await apis[1]!.submit(refundBody);
    expect([rollback.status, refund.status]).toEqual([202, 202]);
    expect((await apis[2]!.submit(betBody)).status).toBe(201);

    for (const [name, id] of [
      ["refund", refund.body.transactionId],
      ["rollback", rollback.body.transactionId],
    ] as const) {
      await pollUntil(
        async () => (await statusOf(apis[0]!, id)) === "PROCESSED",
        {
          timeoutMs: 15_000,
          intervalMs: 100,
          description: `the ${name} to be resolved`,
        },
      );
    }
    expect((await apis[1]!.getWallet(w.id)).balance).toEqual(money("975.00")); // -25 the bet, +25 the refund, -25 its rollback
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(2);
    expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2);
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit", "worker")(
  "C-7 no BET until the TTL: REJECTED REFERENCE_NOT_FOUND and a Rejected event",
  async () => {
    const { apis, sql } = await shortTtl();
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refund = await apis[0]!.submit(refundOf(betBody));
    expect(refund.status).toBe(202);

    await pollUntil(
      async () =>
        (await statusOf(apis[1]!, refund.body.transactionId)) === "REJECTED",
      {
        timeoutMs: 20_000,
        intervalMs: 200,
        description: "the pending refund to expire",
      },
    );
    expect(
      (await apis[1]!.getTransaction(refund.body.transactionId)).failureCode,
    ).toBe("REFERENCE_NOT_FOUND");
    expect(
      await eventsForTransaction(
        sql,
        "WagerTransactionRejected",
        refund.body.transactionId,
      ),
    ).toHaveLength(1);
    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("1000.00"));

    // nothing reopens it: the BET arrives late, and the refund stays rejected
    expect((await apis[0]!.submit(betBody)).status).toBe(201);
    await holdsFor(
      async () =>
        expect(await statusOf(apis[1]!, refund.body.transactionId)).toBe(
          "REJECTED",
        ),
      { durationMs: 2_000, intervalMs: 250 },
    );
    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("975.00"));
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit")(
  "C-7 REFUND and ROLLBACK of the same BET in parallel: exactly one PROCESSED",
  async () => {
    const { apis, sql } = await suite();
    for (const _round of range(5)) {
      const w = await openWallet(apis[0]!, "1000.00");
      const betBody = bet(w, "25.00", `bet-${uuid()}`);
      expect((await apis[0]!.submit(betBody)).status).toBe(201);
      const [r, b] = await Promise.all([
        apis[0]!.submit(refundOf(betBody)),
        apis[1]!.submit(rollbackOf(betBody)),
      ]);

      expect(
        [r.status, b.status].filter((s) => s === 200 || s === 201),
      ).toHaveLength(1);
      const refused = [r, b].find((x) => x.status === 422)!;
      expect(refused.body.failureCode).toBe("ALREADY_REVERSED");
      expect((await apis[2]!.getWallet(w.id)).balance).toEqual(
        money("1000.00"),
      ); // reversed once, not twice
      expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2); // the opening and one reversal
      await assertWalletConsistent(sql, w.id);
    }
  },
  60_000,
);

needs("submit")(
  "C-7 BET, REFUND, ROLLBACK(BET) is 422 and the balance is untouched",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    expect((await apis[0]!.submit(betBody)).status).toBe(201);
    expect((await apis[1]!.submit(refundOf(betBody))).status).toBe(201);
    const rollback = await apis[2]!.submit(rollbackOf(betBody)); // the BET was reversed already

    expect(rollback.status).toBe(422);
    expect(rollback.body.failureCode).toBe("ALREADY_REVERSED");
    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("1000.00"));
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit")(
  "C-7 ROLLBACK of a REFUND debits",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const betBody = bet(w, "25.00", `bet-${uuid()}`);
    const refundBody = refundOf(betBody);
    expect((await apis[0]!.submit(betBody)).status).toBe(201); // 975.00
    expect((await apis[1]!.submit(refundBody)).status).toBe(201); // 1000.00
    expect((await apis[2]!.submit(rollbackOf(refundBody))).status).toBe(201);

    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("975.00"));
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(2); // the bet and the rollback of the refund
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);
