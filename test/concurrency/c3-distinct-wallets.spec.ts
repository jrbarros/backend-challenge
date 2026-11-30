// C-3: distinct wallets in parallel, with no global lock.
import { expect } from "bun:test";
import { money, range, uuid, wagerBody } from "../support/builders";
import { needs } from "../support/caps";
import { entries } from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { holdRowLock } from "../support/sql";
import { bet, openWallet, submitThroughOverload, useSuite } from "./_setup";

const suite = useSuite();

needs("submit")(
  "C-3 20 wallets x 10 operations in parallel end with exact balances",
  async () => {
    const { apis, sql } = await suite();
    const run = uuid();
    const wallets = await Promise.all(
      range(20).map((i) => openWallet(apis[i % 3]!, "100.00")),
    );
    // per wallet: 5 BET of 3.00 and 5 WIN of 2.00, so 100.00 - 15.00 + 10.00 = 95.00, whatever the order they meet the lock in
    const calls = wallets.flatMap((w, wi) =>
      range(10).map((k) => ({
        first: wi + k,
        pauseMs: 50 + (wi % 10) * 5,
        body:
          k % 2 === 0
            ? bet(w, "3.00", `c3-${run}-${wi}-${k}`)
            : wagerBody({
                wallet: w,
                kind: "WIN",
                amount: "2.00",
                externalId: `c3-${run}-${wi}-${k}`,
              }),
      })),
    );
    // 200 requests at once are more than the admission queues take: what is refused as busy is asked again, and every effect is checked below
    const res = await Promise.all(
      calls.map((c) => submitThroughOverload(apis, c.first, c.body, c.pauseMs)),
    );

    expect(res.filter((r) => r.status !== 201)).toEqual([]);
    for (const w of wallets) {
      const wallet = await apis[0]!.getWallet(w.id);
      expect(wallet.balance).toEqual(money("95.00"));
      expect(wallet.version).toBe(11); // the opening credit and ten operations
      expect(await entries(sql, w.id)).toHaveLength(11);
      await assertWalletConsistent(sql, w.id);
    }
  },
  120_000,
);

needs("submit")(
  "C-3 no global lock: a held wallet does not block another",
  async () => {
    const { apis, db } = await suite();
    const run = uuid();
    const a = await openWallet(apis[0]!, "100.00");
    const b = await openWallet(apis[1]!, "100.00");
    const held = await holdRowLock(db.url, "wallets", a.id); // SELECT ... FOR NO KEY UPDATE kept open by the test
    let waiting: ReturnType<(typeof apis)[0]["submit"]> | undefined;
    try {
      waiting = apis[2]!.submit(bet(a, "1.00", `held-${run}`)); // needs the lock the test holds
      const started = performance.now();
      for (let i = 0; i < 5; i++)
        expect(
          (await apis[i % 3]!.submit(bet(b, "1.00", `k${i}-${run}`))).status,
        ).toBe(201);
      expect(performance.now() - started).toBeLessThan(1_500);
      // the hold is real: the operation on A has not gone through
      expect(
        await Promise.race([
          waiting.then(() => "done"),
          Bun.sleep(300).then(() => "waiting"),
        ]),
      ).toBe("waiting");
    } finally {
      await held.release();
    }
    expect((await waiting!).status).toBe(201); // and it does, once the lock is released
    expect((await apis[0]!.getWallet(a.id)).balance).toEqual(money("99.00"));
    expect((await apis[0]!.getWallet(b.id)).balance).toEqual(money("95.00"));
  },
  60_000,
);
