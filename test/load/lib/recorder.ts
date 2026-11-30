// What a phase keeps of the answers it got in its steady window, and how an answer is read against what the scenario expected.
import { Histogram } from "./histogram";
import type { Outcome } from "./outcome";

export type Kind = Outcome["kind"];
const KINDS: Kind[] = ["ok", "business", "conflict", "backpressure", "error"];
// The latency of an answer that did its job. A 503 is fast to say no, a timeout is not a latency: both are counted, neither is timed.
const TIMED: Kind[] = ["ok", "business", "conflict"];

// A 409 is a result only where the scenario sent a request that had to be refused; anywhere else it is an error, and a refusal that was due and
// did not come (a success, or a 422) is one too: it means the idempotency check did not hold.
export function settle(outcome: Outcome, expectConflict: boolean): Kind {
  if (expectConflict)
    return outcome.kind === "conflict" || outcome.kind === "backpressure"
      ? outcome.kind
      : "error";
  return outcome.kind === "conflict" ? "error" : outcome.kind;
}

export interface Summary {
  requests: number;
  byKind: Record<Kind, number>;
  throughputOk: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
  errorRate: number;
  errors: Record<string, number>; // what the errors were: each cause and how many of it
}

export class PhaseRecorder {
  private readonly counts = Object.fromEntries(
    KINDS.map((k) => [k, 0]),
  ) as Record<Kind, number>;
  private readonly latency = new Histogram();
  private readonly causes = new Map<string, number>();

  // `cause` is what came back, in a few words (a status and its code, or the failure of the connection): kept of the errors only
  record(kind: Kind, latencyMs: number, cause = "causa não registrada"): void {
    this.counts[kind]++;
    if (kind === "error")
      this.causes.set(cause, (this.causes.get(cause) ?? 0) + 1);
    if (TIMED.includes(kind)) this.latency.record(latencyMs);
  }

  summary(steadyMs: number): Summary {
    const requests = KINDS.reduce((sum, k) => sum + this.counts[k], 0);
    return {
      requests,
      byKind: { ...this.counts },
      throughputOk: this.counts.ok / (steadyMs / 1000),
      p50: this.latency.percentile(50),
      p95: this.latency.percentile(95),
      p99: this.latency.percentile(99),
      p999: this.latency.percentile(99.9),
      max: this.latency.max,
      errorRate: requests === 0 ? 0 : this.counts.error / requests,
      errors: Object.fromEntries(this.causes),
    };
  }
}
