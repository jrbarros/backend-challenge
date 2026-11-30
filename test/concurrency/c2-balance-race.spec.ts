// C-2: the required scenario of spec section 8: two BETs of 80.00 on a wallet of 100.00 at the same time.
import { expect } from "bun:test";
import { money, range, uuid } from "../support/builders";
import { needs } from "../support/caps";
import { entries } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { bet, openWallet, useSuite } from "./_setup";

const suite = useSuite();

needs("submit")(
  "C-2 two BET 80.00 on 100.00 BRL: one PROCESSED, one REJECTED, 20.00",
  async () => {
    const { apis, sql } = await suite();
    for (const round of range(20)) {
      const w = await openWallet(apis[0]!, "100.00");
      const [idA, idB] = [`tx-a-${round}-${uuid()}`, `tx-b-${round}-${uuid()}`]; // new ids each round: the key is global to the provider
      const [a, b] = await Promise.all([
        apis[0]!.submit(bet(w, "80.00", idA)),
        apis[1]!.submit(bet(w, "80.00", idB)),
      ]);

      expect([a.status, b.status].sort()).toEqual([201, 422]);
      const [done, refused] = a.status === 201 ? [a, b] : [b, a];
      expect(refused.body.failureCode).toBe("INSUFFICIENT_FUNDS");
      expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("20.00"));
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);

      // the same two again: replays, and the debit is not repeated
      const [a2, b2] = await Promise.all([
        apis[0]!.submit(bet(w, "80.00", idA)),
        apis[1]!.submit(bet(w, "80.00", idB)),
      ]);
      expect([a2.body.idempotentReplay, b2.body.idempotentReplay]).toEqual([
        true,
        true,
      ]);
      expect((a.status === 201 ? a2 : b2).status).toBe(200);
      expect((a.status === 201 ? a2 : b2).body.transactionId).toBe(
        done.body.transactionId,
      );
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
      expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("20.00"));
      await assertWalletConsistent(sql, w.id);
    }
  },
  120_000,
);

needs("submit")(
  "C-2 equal values: 150 BET of 1.00 on 100.00 give 100 PROCESSED, 50 REJECTED, balance 0.00",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "100.00");
    const run = uuid();
    const res = await Promise.all(
      range(150).map((i) =>
        apis[i % 3]!.submit(bet(w, "1.00", `eq-${run}-${i}`)),
      ),
    );

    expect(res.filter((r) => r.status === 201)).toHaveLength(100);
    const refused = res.filter((r) => r.status === 422);
    expect(refused).toHaveLength(50);
    expect(new Set(refused.map((r) => r.body.failureCode))).toEqual(
      new Set(["INSUFFICIENT_FUNDS"]),
    );
    const wallet = await apis[2]!.getWallet(w.id);
    expect(wallet.balance).toEqual(money("0.00"));
    expect(wallet.version).toBe(101); // the opening credit and 100 debits
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(100);
    await assertWalletConsistent(sql, w.id);
  },
  120_000,
);
