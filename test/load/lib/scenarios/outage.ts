// What the two outage scenarios share: how long the system takes to be back once the proxy is restored.
import { pollUntil } from "../../../support/poll";

// Milliseconds from `since` (the instant the proxy went back to forward) until `back` says yes; NaN when it does not within timeoutMs, which the
// report shows as "did not recover". A probe that throws counts as "not yet".
export async function timeUntil(
  back: () => Promise<boolean>,
  o: { since: number; pollMs: number; timeoutMs: number },
): Promise<number> {
  try {
    await pollUntil(back, {
      timeoutMs: o.timeoutMs,
      intervalMs: o.pollMs,
      description: "the system to be back",
    });
    return performance.now() - o.since;
  } catch {
    return Number.NaN;
  }
}
