// L-2: the hot wallet. All the traffic goes to one wallet, or `share` of it with the rest spread over a few others: the wallet lock is the limit.
// BET and WIN of 1.00 in equal parts, and a balance nobody gets to the end of, so the answers are decided by the lock and not by the funds.
import type { Scenario } from "../phases";
import { newBody, openWallets } from "./common";

export function hotWallet(o: { share?: number } = {}): Scenario {
  const share = o.share ?? 1;
  return {
    name: share === 1 ? "hot-wallet" : `hot-wallet-${Math.round(share * 100)}`,
    mode: "closed",
    async setup(ctx) {
      await openWallets(ctx, share === 1 ? 1 : 20, "1000000.00");
    },
    next(ctx) {
      const wallet =
        ctx.rng() < share || ctx.wallets.length === 1
          ? ctx.wallets[0]!
          : ctx.wallets[1 + Math.floor(ctx.rng() * (ctx.wallets.length - 1))]!;
      return { body: newBody(wallet, ctx.rng() < 0.5 ? "BET" : "WIN") };
    },
  };
}
