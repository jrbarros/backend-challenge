// The worker of the transactions that wait for their reference (DESIGN 6.6, ADR 0009). The wake-up makes a row due the moment its reference finishes; this
// is what looks at the rows that are due, and it is scheduled: it runs in every instance with the `worker` role, with nothing to call it.
// A pass claims a few due rows with a short lease (one statement, no transaction left open), and then gives each row to the use case, which
// decides it in a transaction of its own under the lock of the wallet. The rows of one wallet go one at a time; wallets go side by side.
// A worker that dies with rows claimed leaves leases that end, and another worker takes the rows: nothing is decided twice, because the one that
// decides must still find its own lease in the row when it holds the wallet.
import type { Config } from "../../../config/config";
import type { CircuitBreaker } from "../../../database/circuit-breaker";
import type { Database } from "../../../database/database";
import { DbError } from "../../../database/db-error";
import { AppError } from "../../../shared/errors";
import { log } from "../../../shared/logger";
import type { PendingRepository } from "../infrastructure/pending.repository";
import type {
  PendingOutcome,
  ProcessWagerTransaction,
} from "./process-wager-transaction";
import type { RecoveryGrace } from "./recovery-grace";

export interface PendingWorkerDeps {
  config: Config;
  db: Database;
  pending: PendingRepository;
  useCase: Pick<ProcessWagerTransaction, "resolvePending">;
  breaker: CircuitBreaker;
  grace: RecoveryGrace;
}
export interface PassResult {
  claimed: number;
  processed: number;
  rejected: number;
  waiting: number;
  gaveUp: number;
}

const ERROR_BACKOFF_MIN_MS = 200;
const ERROR_BACKOFF_MAX_MS = 5_000;
const COUNTED = {
  PROCESSED: "processed",
  REJECTED: "rejected",
  WAITING: "waiting",
  GAVE_UP: "gaveUp",
} as const;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

const codeOf = (error: unknown): string =>
  error instanceof AppError
    ? error.code
    : error instanceof DbError
      ? (error.sqlstate ?? error.kind)
      : error instanceof Error
        ? error.name
        : "UNKNOWN";

export class PendingWorker {
  private readonly stopping = new AbortController();
  private loop?: Promise<void>;

  constructor(private readonly d: PendingWorkerDeps) {}

  start(): void {
    this.loop ??= this.run();
  }

  // Finishes the pass in hand: a row that is being decided is decided. What the pass had claimed and not started is left to its lease.
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  // One pass. An error of the grace or of the claim is thrown (the loop waits and tries again); an error of one row is that row's alone.
  async runOnce(): Promise<PassResult> {
    const t = this.d.config.timings;
    await this.d.grace.applyIfNeeded(); // before the claim: a deadline that passed while the service was blind is not held against a row
    const claims = await this.d.pending.claimDue(this.d.db, {
      limit: t.pendingBatch,
      leaseMs: t.pendingLeaseMs,
    });
    const result: PassResult = {
      claimed: claims.length,
      processed: 0,
      rejected: 0,
      waiting: 0,
      gaveUp: 0,
    };
    const byWallet = new Map<string, typeof claims>();
    for (const claim of claims)
      byWallet.set(claim.walletId, [
        ...(byWallet.get(claim.walletId) ?? []),
        claim,
      ]); // oldest first, as claimed
    const wallets = [...byWallet.values()];
    let next = 0;
    const runner = async () => {
      for (let i = next++; i < wallets.length; i = next++) {
        for (const claim of wallets[i]!)
          result[COUNTED[await this.resolve(claim)]]++; // one wallet, one row at a time
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(t.pendingConcurrency, wallets.length) },
        runner,
      ),
    );
    return result;
  }

  private async resolve(claim: {
    id: string;
    leaseMark: Date;
  }): Promise<PendingOutcome> {
    // Stopping, or the database went out during the pass: what was not started is not tried (each try would only wait for its timeout). Its lease
    // ends and it is claimed again, here or in another instance.
    if (this.stopping.signal.aborted || this.d.breaker.state !== "closed")
      return "GAVE_UP";
    try {
      return await this.d.useCase.resolvePending({
        transactionId: claim.id,
        leaseMark: claim.leaseMark,
        correlationId: crypto.randomUUID(),
      });
    } catch (error) {
      // Whatever went wrong is this row's: the rest of its wallet and of the pass go on, and the row comes back when its lease ends.
      log.warn({
        event: "pending_resolution_failed",
        transactionId: claim.id,
        errorCode: codeOf(error),
      });
      return "GAVE_UP";
    }
  }

  private async run(): Promise<void> {
    const signal = this.stopping.signal;
    let backoffMs = 0;
    let lastError = "";
    while (!signal.aborted) {
      try {
        await this.d.breaker.whenClosed(signal); // nothing is claimed while the database is out
      } catch {
        return; // stopping
      }
      try {
        const pass = await this.runOnce();
        backoffMs = 0;
        lastError = "";
        if (pass.claimed > 0) continue; // there may be more, and what was just resolved may have made its dependents due: no wait
      } catch (error) {
        // a database that is out is waited out with a growing pause, and said once per kind of error, never in a tight loop
        const kind = codeOf(error);
        if (kind !== lastError)
          log.warn({ event: "pending_pass_failed", errorCode: kind });
        lastError = kind;
        backoffMs =
          backoffMs === 0
            ? ERROR_BACKOFF_MIN_MS
            : Math.min(backoffMs * 2, ERROR_BACKOFF_MAX_MS);
        await sleep(backoffMs, signal);
        continue;
      }
      await sleep(this.d.config.timings.pendingPollMs, signal);
    }
  }
}
