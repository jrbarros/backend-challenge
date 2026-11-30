// L-4: new transactions with replays and conflicts among them: 10% send again something sent before, exactly as it was (a replay), and 5% send a
// key that was used before with another amount (a conflict the system must refuse, so the scenario says it expects one). Both start from requests
// the system has already answered: against one still in flight the conflicting request could arrive first, and then it is the original that gets the 409.
import type { SubmitBody } from "../../../support/builders";
import { defaultKey, type Scenario } from "../phases";
import { newBody, openWallets } from "./common";

const HISTORY = 1000;

export function mixed(): Scenario {
  const history: SubmitBody[] = [];
  return {
    name: "mixed",
    mode: "closed",
    async setup(ctx) {
      await openWallets(ctx, 50, "100000.00");
    },
    next(ctx) {
      const r = ctx.rng();
      if (history.length > 0 && r < 0.15) {
        const original = history[Math.floor(ctx.rng() * history.length)]!;
        if (r < 0.1) return { body: original };
        const amount = original.money.amount === "1.01" ? "1.02" : "1.01";
        return {
          body: { ...original, money: { ...original.money, amount } },
          key: defaultKey(original),
          expectConflict: true,
        };
      }
      return {
        body: newBody(
          ctx.wallets[Math.floor(ctx.rng() * ctx.wallets.length)]!,
          ctx.rng() < 0.5 ? "BET" : "WIN",
        ),
      };
    },
    observe(_ctx, sent, outcome) {
      if (
        sent.expectConflict ||
        (outcome.kind !== "ok" && outcome.kind !== "business")
      )
        return;
      history.push(sent.body);
      if (history.length > HISTORY) history.shift();
    },
  };
}
