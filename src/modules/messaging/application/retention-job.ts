import type { Config } from "../../../config/config";
import { log } from "../../../shared/logger";
import type { RetentionRepository } from "../infrastructure/retention.repository";

const BATCH = 1_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// Runs the three purges every PURGE_INTERVAL_MS, with the publisher. A failure (the database is out) is said once per kind and tried again at
// the next interval: nothing here is urgent, and the rows only wait.
export class RetentionJob {
  private timer?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private running?: Promise<void>;
  private lastError = "";

  constructor(
    private readonly config: Config,
    private readonly repo: RetentionRepository,
  ) {}

  start(): void {
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.running; // a purge in hand is let finish: its batches are small
  }

  async runOnce(): Promise<{
    outbox: number;
    inbox: number;
    failures: number;
  }> {
    const t = this.config.timings;
    return {
      outbox: await this.repo.purgeOutbox({
        olderThanMs: t.outboxRetentionHours * HOUR_MS,
        batch: BATCH,
      }),
      inbox: await this.repo.purgeInbox({
        olderThanMs: t.inboxRetentionDays * DAY_MS,
        batch: BATCH,
      }),
      failures: await this.repo.purgeFailures({
        olderThanMs: t.inboxRetentionDays * DAY_MS,
        batch: BATCH,
      }),
    };
  }

  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.running = this.runOnce()
        .then(() => {
          this.lastError = "";
        })
        .catch((error: unknown) => {
          const kind = error instanceof Error ? error.name : "UnknownError";
          if (kind !== this.lastError)
            log.warn({ event: "retention_failed", errorCode: kind });
          this.lastError = kind;
        })
        .finally(() => this.schedule());
    }, this.config.timings.purgeIntervalMs);
  }
}
