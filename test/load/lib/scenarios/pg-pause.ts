// L-8: Postgres stops answering for a while under an HTTP load, and the connections stay open, as when the process is stopped. The app should
// say 503 with Retry-After and nothing else, and be well again soon after.
import type { TcpProxy } from '../../../support/tcp-proxy';
import type { PhaseResult } from '../phases';
import { timeUntil } from './outage';

export async function runPgPause(o: {
  pgProxy: TcpProxy;
  pauseMs: number;
  phase: () => Promise<PhaseResult>; // the HTTP load; it runs from the start to beyond the end of the pause
  ready: () => Promise<boolean>; // true when the app takes requests as usual again (/health/ready answers 200)
  pauseAfterMs?: number; // a lead-in before the pause (default 0)
  pollMs?: number;
  recoveryTimeoutMs?: number;
}): Promise<{ phase: PhaseResult; backpressure: number; otherErrors: number; recoveryMs: number }> {
  const running = o.phase();
  running.catch(() => {}); // a failure of the phase is thrown below, once Postgres is back
  await Bun.sleep(o.pauseAfterMs ?? 0);
  o.pgProxy.setMode('blackhole'); // paused, not down: accepted and never answered
  await Bun.sleep(o.pauseMs);
  o.pgProxy.setMode('forward');
  const recoveryMs = await timeUntil(o.ready, { since: performance.now(), pollMs: o.pollMs ?? 250, timeoutMs: o.recoveryTimeoutMs ?? 60_000 });
  const phase = await running;
  // 503 is the answer the app is meant to give (counted apart, as backpressure); every other failure is an error
  return { phase, backpressure: phase.byKind.backpressure, otherErrors: phase.byKind.error, recoveryMs };
}
