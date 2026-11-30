// What the scenarios share: opening wallets through the API, and a request body that is new every time.
import { money, uuid, wagerBody } from "../../../support/builders";
import type { LoadContext } from "../phases";

// Wallets are opened a few at a time, through the instances in turn; the balance each one starts with is written down for the reconciliation.
export async function openWallets(
  ctx: LoadContext,
  count: number,
  balance: string,
): Promise<void> {
  const created = ctx.wallets.length;
  const opened: { id: string; playerId: string }[] = new Array(count);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < count; i = next++) {
      opened[i] = await ctx.apis[i % ctx.apis.length]!.createWallet({
        playerId: uuid(),
        initialBalance: money(balance),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(20, count) }, worker));
  for (const w of opened) {
    ctx.wallets.push(w);
    ctx.initialBalances.set(w.id, balance);
  }
  void created;
}

// each body is a round of its own: a reversal has to be of the same round as what it reverses
export const newBody = (
  wallet: { id: string; playerId: string },
  kind: "BET" | "WIN" | "LOSS",
  amount = "1.00",
) =>
  wagerBody({
    wallet,
    kind,
    amount,
    externalId: `ld-${uuid()}`,
    roundId: `round-${uuid()}`,
  });
