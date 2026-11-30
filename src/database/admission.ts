import { AppError } from "../shared/errors";

export interface AdmissionState {
  active: number;
  queued: number;
}
interface Waiter {
  resolve(): void;
  reject(error: AppError): void;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
}

// Bounds work before it reaches a pool, across wallets and entry points. A rejected job never ran and cannot commit later.
export class DatabaseAdmission {
  private active = 0;
  private readonly queue: Waiter[] = [];
  private closed = false;

  constructor(
    private readonly o: {
      maxInFlight: number;
      maxQueue: number;
      maxWaitMs: number;
      onChange?: (state: AdmissionState) => void;
      onReject?: () => void;
    },
  ) {}

  get state(): AdmissionState {
    return { active: this.active, queued: this.queue.length };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw this.busy();
    if (this.active < this.o.maxInFlight) {
      this.active++;
      this.changed();
    } else {
      if (this.queue.length >= this.o.maxQueue) throw this.busy();
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          deadline: performance.now() + this.o.maxWaitMs,
          timer: setTimeout(() => {
            const index = this.queue.indexOf(waiter);
            if (index < 0) return;
            this.queue.splice(index, 1);
            this.changed();
            reject(this.busy());
          }, this.o.maxWaitMs),
        };
        this.queue.push(waiter);
        this.changed();
      });
    }
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.queue.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(this.busy());
    }
    this.changed();
  }

  private release(): void {
    for (let next = this.queue.shift(); next; next = this.queue.shift()) {
      clearTimeout(next.timer);
      if (performance.now() >= next.deadline) {
        next.reject(this.busy());
        continue;
      }
      this.changed();
      next.resolve(); // transfer the occupied slot directly to the next job
      return;
    }
    this.active--;
    this.changed();
  }

  private changed(): void {
    this.o.onChange?.(this.state);
  }
  private busy(): AppError {
    this.o.onReject?.();
    return new AppError("SERVICE_BUSY");
  }
}
