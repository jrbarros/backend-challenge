// What readiness is made of: named checks, each answering whether one dependency is usable, run together with a time limit each. Liveness has
// none of this: a process that is alive is alive even when Postgres is not (an orchestrator must not restart it for that).
export type CheckValue = "up" | "down" | "closed" | "open";
export type Check = () => Promise<CheckValue>;

export interface ReadyReport {
  ok: boolean;
  body: { status: "ok" | "degraded"; checks: Record<string, CheckValue> };
}

const HEALTHY: CheckValue[] = ["up", "closed"];

export class HealthRegistry {
  private readonly checks = new Map<string, Check>();
  private draining = false;

  register(name: string, check: Check): void {
    this.checks.set(name, check);
  }

  // At the start of a shutdown: not ready any more, so nothing new is sent here, while the work in progress finishes.
  drain(): void {
    this.draining = true;
  }

  async ready(timeoutMs = 1_000): Promise<ReadyReport> {
    const entries = await Promise.all(
      [...this.checks].map(
        async ([name, check]) =>
          [name, await withLimit(check(), timeoutMs)] as const,
      ),
    );
    const checks = Object.fromEntries(entries);
    const ok =
      !this.draining && entries.every(([, value]) => HEALTHY.includes(value));
    return { ok, body: { status: ok ? "ok" : "degraded", checks } };
  }
}

// A check that throws, or does not answer in time, says `down`: an unusable dependency, not a failure of the endpoint.
async function withLimit(
  check: Promise<CheckValue>,
  timeoutMs: number,
): Promise<CheckValue> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<CheckValue>((resolve) => {
    timer = setTimeout(() => resolve("down"), timeoutMs);
  });
  try {
    return await Promise.race([check.catch((): CheckValue => "down"), limit]);
  } finally {
    clearTimeout(timer);
  }
}
