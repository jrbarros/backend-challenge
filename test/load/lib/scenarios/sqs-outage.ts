// L-7: the queue goes away for a while under an HTTP load. Writing does not depend on it, so the HTTP numbers should hold; the events pile up in
// the outbox and drain when the queue is back, and the time that takes is the finding.
import { holdsFor } from "../../../support/poll";
import type { Switch } from "../docker-faults";
import type { PhaseResult } from "../phases";
import { timeUntil } from "./outage";

export async function runSqsOutage(o: {
  sqsProxy: Switch; // a TCP proxy in front of the queue, or Docker when the system runs in containers
  cutMs: number;
  phase: () => Promise<PhaseResult>; // the HTTP load, already tuned (50% of saturation); it runs from the start to beyond the end of the cut
  backlog: () => Promise<number>; // the events waiting to be published, now (the outbox rows with no published_at)
  cutAfterMs?: number; // a lead-in before the cut, in which the usual backlog is read (default 0: the one read at the start)
  pollMs?: number;
  recoveryTimeoutMs?: number;
}): Promise<{ phase: PhaseResult; backlogPeak: number; recoveryMs: number }> {
  const pollMs = o.pollMs ?? 250;
  let peak = 0;
  let usual = 0; // the highest backlog read before the cut: what "back to normal" means while the load goes on
  const read = async () => {
    const backlog = await o.backlog();
    peak = Math.max(peak, backlog);
    return backlog;
  };

  const running = o.phase();
  running.catch(() => {}); // a failure of the phase is thrown below, once the queue is back
  try {
    await holdsFor(async () => void (usual = Math.max(usual, await read())), {
      durationMs: o.cutAfterMs ?? 0,
      intervalMs: pollMs,
    });
    await o.sqsProxy.setMode("drop");
    await holdsFor(async () => void (await read()), {
      durationMs: o.cutMs,
      intervalMs: pollMs,
    });
  } finally {
    await o.sqsProxy.setMode("forward");
  }
  // the clock for the recovery starts at the restore; the load goes on while it drains
  const recoveryMs = await timeUntil(async () => (await read()) <= usual, {
    since: performance.now(),
    pollMs,
    timeoutMs: o.recoveryTimeoutMs ?? 120_000,
  });
  return { phase: await running, backlogPeak: peak, recoveryMs };
}
