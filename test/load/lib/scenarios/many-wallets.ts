// L-1: many wallets. Each request goes to a wallet at random: 60% BET, 25% WIN, 10% LOSS and 5% the reversal of a BET of the same wallet that
// the system has already confirmed (one it has not confirmed could come back as pending, and its effect would be missing from the ledger).
import type { SubmitBody } from "../../../support/builders";
import type { Scenario } from "../phases";
import { newBody, openWallets } from "./common";

export function manyWallets(o: { wallets?: number } = {}): Scenario {
  const confirmed = new Map<string, SubmitBody[]>(); // BETs confirmed and not reversed yet, by wallet
  return {
    name: "many-wallets",
    mode: "closed",
    async setup(ctx) {
      await openWallets(ctx, o.wallets ?? 200, "1000.00");
    },
    next(ctx) {
      const wallet = ctx.wallets[Math.floor(ctx.rng() * ctx.wallets.length)]!;
      const r = ctx.rng();
      if (r < 0.6) return { body: newBody(wallet, "BET") };
      if (r < 0.85) return { body: newBody(wallet, "WIN") };
      if (r < 0.95) return { body: newBody(wallet, "LOSS") };
      const original = confirmed.get(wallet.id)?.pop();
      if (!original) return { body: newBody(wallet, "BET") };
      return {
        body: {
          ...newBody(wallet, "BET"),
          kind: "REFUND",
          roundId: original.roundId,
          referenceExternalTransactionId: original.externalTransactionId,
          money: original.money,
        },
        refKind: "BET",
      };
    },
    observe(_ctx, sent, outcome) {
      if (
        sent.body.kind !== "BET" ||
        outcome.kind !== "ok" ||
        outcome.transactionId === undefined
      )
        return;
      const list = confirmed.get(sent.body.walletId) ?? [];
      list.push(sent.body);
      confirmed.set(sent.body.walletId, list);
    },
  };
}
