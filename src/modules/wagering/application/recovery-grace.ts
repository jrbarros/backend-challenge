// The grace after the service was blind (DESIGN 6.6). While the database is out nothing arrives, and the deadline of a transaction that waits for
// its reference goes on passing: when the service comes back, the reference may be sitting in the queue, and the first look of the worker would
// reject its dependent for a deadline nobody could have met. So before the worker claims anything, at the start of the process and after every
// time the breaker closes, the deadlines that are near or past get at least `graceMs` more. A far deadline is left alone.
import type { CircuitBreaker } from "../../../database/circuit-breaker";
import type { Database } from "../../../database/database";
import { log } from "../../../shared/logger";
import type { PendingRepository } from "../infrastructure/pending.repository";

export class RecoveryGrace {
  private answered = -1; // the count of closes it has answered: none yet, so the start of the process counts as a recovery

  constructor(
    private readonly d: {
      pending: PendingRepository;
      db: Database;
      breaker: Pick<CircuitBreaker, "closes">;
      graceMs: number;
    },
  ) {}

  // Called by the worker before every claim. One statement when there is a recovery to answer, nothing otherwise; a statement that fails leaves
  // the recovery unanswered, and the next pass tries again before it claims.
  async applyIfNeeded(): Promise<number> {
    const closes = this.d.breaker.closes;
    if (closes === this.answered) return 0;
    const extended = await this.d.pending.extendExpiry(
      this.d.db,
      this.d.graceMs,
    );
    this.answered = closes;
    if (extended > 0) log.info({ event: "pending_recovery_grace_applied" });
    return extended;
  }
}
