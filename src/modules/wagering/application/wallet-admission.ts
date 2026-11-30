// Admission by wallet, in memory: at most `maxInFlight` requests of one wallet run at a time in this process, the others wait in a queue of
// bounded size and bounded time, and what does not fit is told to come back (WALLET_BUSY, a 503). It keeps the pool from filling with
// requests that would only wait for the same row lock, and it keeps a stuck wallet from taking the process with it: other wallets never wait.
// It is an optimisation and never the guarantee: with three instances the requests still meet at the database, which is what decides.
import { AppError } from "../../../shared/errors";

interface Waiter {
  resolve: () => void;
  reject: (error: AppError) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Slot {
  inFlight: number;
  queue: Waiter[];
}

export class WalletAdmission {
  private readonly slots = new Map<string, Slot>();

  constructor(
    private readonly o: {
      maxInFlight: number;
      maxQueue: number;
      maxWaitMs: number;
    },
  ) {}

  async run<T>(walletId: string, fn: () => Promise<T>): Promise<T> {
    const slot = this.slots.get(walletId) ?? { inFlight: 0, queue: [] };
    this.slots.set(walletId, slot);
    if (slot.inFlight < this.o.maxInFlight) {
      slot.inFlight++;
    } else {
      if (slot.queue.length >= this.o.maxQueue) {
        this.forgetIfIdle(walletId, slot);
        throw new AppError("WALLET_BUSY");
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            slot.queue.splice(slot.queue.indexOf(waiter), 1);
            reject(new AppError("WALLET_BUSY"));
          }, this.o.maxWaitMs),
        };
        slot.queue.push(waiter);
      });
    }
    try {
      return await fn();
    } finally {
      this.release(walletId, slot);
    }
  }

  // The number of wallets with something running or waiting: what the tests look at to see that nothing is kept for ever.
  size(): number {
    return this.slots.size;
  }

  // The turn goes to the next in line (its slot is the one that is freed); with nobody waiting the slot is given back.
  private release(walletId: string, slot: Slot): void {
    const next = slot.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    slot.inFlight--;
    this.forgetIfIdle(walletId, slot);
  }

  private forgetIfIdle(walletId: string, slot: Slot): void {
    if (slot.inFlight === 0 && slot.queue.length === 0)
      this.slots.delete(walletId);
  }
}
