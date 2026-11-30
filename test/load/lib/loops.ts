// The two ways to put load on a system. The open loop sends at a rate whatever the system answers, so a stall shows up as the latency of
// every request that was meant to go out during it (measure from `intendedAtMs`); the closed loop waits for each answer before it sends the
// next one, so a stall slows the load down and hides itself (coordinated omission).
const realNow = () => performance.now();

// `send` must settle its own failures into the report: a rejection is passed on, but only when it happens before the plan is fully launched.
export async function runOpenLoop(o: {
  ratePerSec: number;
  durationMs: number;
  send: (intendedAtMs: number) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ sent: number; maxScheduleLagMs: number }> {
  const now = o.now ?? realNow;
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const start = now();
  const interval = 1000 / o.ratePerSec;
  const total = Math.floor((o.durationMs * o.ratePerSec) / 1000);
  let maxScheduleLagMs = 0;
  let failed = false;
  let failure: unknown;
  for (let i = 0; i < total; i++) {
    const intendedAt = start + i * interval;
    // a sleep may wake up a little early: sleep again for what is left. Behind schedule there is nothing to wait for, and it goes out at once.
    for (let wait = intendedAt - now(); wait > 0; wait = intendedAt - now())
      await sleep(wait);
    maxScheduleLagMs = Math.max(maxScheduleLagMs, now() - intendedAt);
    o.send(intendedAt).catch((error) => {
      if (!failed) [failed, failure] = [true, error];
    });
  }
  if (failed) throw failure;
  return { sent: total, maxScheduleLagMs };
}

export async function runClosedLoop(o: {
  concurrency: number;
  durationMs: number;
  send: () => Promise<void>;
  now?: () => number;
}): Promise<{ sent: number }> {
  const now = o.now ?? realNow;
  const end = now() + o.durationMs;
  let sent = 0;
  const worker = async () => {
    while (now() < end) {
      await o.send();
      sent++;
    }
  };
  await Promise.all(Array.from({ length: o.concurrency }, worker));
  return { sent };
}
