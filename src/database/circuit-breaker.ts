// The circuit breaker of the database. It is fed by what says the database is not there (DbError of kind TRANSIENT_INFRA: no connection, a
// connection that died, a server that does not answer in time), from HTTP and from the consumer alike, and never by what the database says
// about a request (a rule of the schema, a lock that did not come, a deadlock): those are the caller's business and the database is fine.
//
//   closed     everything runs.
//   open       the consumer receives nothing; HTTP is not gated (it answers 503 by itself), but readiness says `open`.
//   half-open  the cooldown is over and a probe is in flight.
//
// The probe belongs to the breaker, on its own timer, so that an instance that does not consume still closes its own breaker. It must be
// a connection of its own with its own time limit (Database.ping), never one from the pool: a frozen server would keep it for ever.
// The cooldown starts at the minimum, doubles with every failed probe up to the maximum, and goes back to the minimum when it closes.
export type BreakerState = "closed" | "open" | "half-open";

interface Waiter {
  resolve(): void;
  reject(reason: unknown): void;
}

export class CircuitBreaker {
  private current: BreakerState = "closed";
  private cooldown: number;
  private timer?: ReturnType<typeof setTimeout>;
  private epoch = 0; // grows each time the breaker closes: a probe that ends after that belongs to a closed chapter and is ignored
  private disposed = false;
  private readonly waiters = new Set<Waiter>();

  constructor(
    private readonly o: {
      minCooldownMs: number;
      maxCooldownMs: number;
      probe: () => Promise<void>; // resolves when the database answers, rejects when it does not, within a time of its own
      onChange?: (open: boolean) => void; // closed to open (true) and back (false); not on open to half-open
    },
  ) {
    this.cooldown = o.minCooldownMs;
  }

  get state(): BreakerState {
    return this.current;
  }

  get cooldownMs(): number {
    return this.cooldown;
  }

  // How many times it closed. Whoever owes something to every recovery (the grace of the pending transactions) compares it with the last value it
  // answered, instead of listening: a recovery that happened while it was busy is not missed, and two in a row are answered once.
  get closes(): number {
    return this.epoch;
  }

  // Opens it, and the probe comes after the cooldown. While it is open or half-open, more failures say nothing new: no second timer.
  reportInfraFailure(): void {
    if (this.current !== "closed" || this.disposed) return;
    this.current = "open";
    this.o.onChange?.(true);
    this.schedule();
  }

  // A call that worked. While half-open the database has answered: it closes. While open it is only a call that was already running.
  reportSuccess(): void {
    if (this.current === "half-open") this.close();
  }

  // An immediate probe, for a handler that ran out of time (the database may be frozen): true if the database answered, and then an open
  // breaker closes; false if not, and then a closed one opens.
  async probeNow(): Promise<boolean> {
    const epoch = this.epoch;
    try {
      await this.o.probe();
    } catch {
      this.reportInfraFailure();
      return false;
    }
    if (this.current !== "closed" && epoch === this.epoch) this.close();
    return true;
  }

  // Resolves at once when closed, and when it closes otherwise. Rejects when the signal aborts: whoever waits for the database must also be
  // able to stop waiting.
  whenClosed(signal?: AbortSignal): Promise<void> {
    if (this.current === "closed") return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.waiters.delete(waiter);
        reject(abortReason(signal!));
      };
      const waiter: Waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.timer = setTimeout(
      () => void this.probeAfterCooldown(),
      this.cooldown,
    );
  }

  private async probeAfterCooldown(): Promise<void> {
    if (this.disposed) return;
    this.current = "half-open";
    const epoch = this.epoch;
    let answered = true;
    try {
      await this.o.probe();
    } catch {
      answered = false;
    }
    if (this.disposed || epoch !== this.epoch || this.current !== "half-open")
      return; // closed in the meantime, by a success or by probeNow
    if (answered) {
      this.close();
      return;
    }
    this.cooldown = Math.min(this.cooldown * 2, this.o.maxCooldownMs);
    this.current = "open";
    this.schedule();
  }

  private close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.current = "closed";
    this.cooldown = this.o.minCooldownMs;
    this.epoch++;
    this.o.onChange?.(false);
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters.clear();
  }
}

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("aborted", "AbortError");
