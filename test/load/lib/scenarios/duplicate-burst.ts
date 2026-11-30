// L-3: bursts of identical requests. The same request is sent `burst` times in a row (the rate per second comes from the load), then another one;
// on a hot key it is the same request for ever. Whatever the system answers, the key has one effect.
import type { SubmitBody } from "../../../support/builders";
import type { Scenario } from "../phases";
import { newBody, openWallets } from "./common";

export function duplicateBurst(o: {
  burst: 50 | 200;
  hotKey: boolean;
}): Scenario {
  let sent = 0;
  let current: SubmitBody | undefined;
  return {
    name: `duplicate-burst-${o.burst}${o.hotKey ? "-hot-key" : ""}`,
    mode: "closed",
    async setup(ctx) {
      await openWallets(ctx, o.hotKey ? 1 : 20, "1000000.00");
    },
    next(ctx) {
      if (current === undefined || (!o.hotKey && sent % o.burst === 0))
        current = newBody(
          ctx.wallets[Math.floor(ctx.rng() * ctx.wallets.length)]!,
          "BET",
        );
      sent++;
      return { body: current };
    },
  };
}
