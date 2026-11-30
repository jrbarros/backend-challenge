// The metrics of the service, in a registry of its own (never the global one, so two instances in one test process do not share counters).
// Every metric of the contract with the tests (TEST-DESIGN section 3) is registered at construction: a metric that is not exposed at all
// is an error to a client that reads it, and a zero must be a real zero. The methods are the ones the use cases call; the other metrics are
// public fields for the modules that own them (the consumer, the publisher, the health and the HTTP layer).
import { Counter, Gauge, Histogram, Registry } from "prom-client";
import type { Reader } from "../../database/database";

// How many events are pending, and how old the oldest is. The oldest is the pending event with the lowest seq (the order they were written
// in), read as one row through the index by seq: the minimum of created_at over everything pending read every pending row, 70 to 300 ms against
// a backlog of 200 000 events, on every scrape of every instance. (`attempts >= 0`, always true, is what lets that index be used: record 0011.)
export const OUTBOX_GAUGES_SQL = `
select (select count(*) from outbox_messages where published_at is null and failed_at is null)::int as pending,
       coalesce((select extract(epoch from now() - o.created_at)
                   from outbox_messages o
                  where o.published_at is null and o.failed_at is null and o.attempts >= 0
                  order by o.seq
                  limit 1), 0)::float8 as lag`;

export class AppMetrics {
  readonly registry = new Registry();
  private readonly counter = (
    name: string,
    help: string,
    labelNames: string[] = [],
  ) => new Counter({ name, help, labelNames, registers: [this.registry] });
  private readonly gauge = (name: string, help: string) =>
    new Gauge({ name, help, registers: [this.registry] });

  private readonly transactions = this.counter(
    "wager_transactions_total",
    "Transactions that reached a state, by status and kind",
    ["status", "kind"],
  );
  private readonly replays = this.counter(
    "idempotent_replays_total",
    "Requests answered with the stored result of an earlier one",
  );
  private readonly conflicts = this.counter(
    "idempotency_conflicts_total",
    "Requests refused because their key or external id belongs to another request",
  );
  readonly retries = this.counter(
    "retries_total",
    "Messages given back to the queue to be tried again",
  );
  readonly dlqMessages = this.counter(
    "dlq_messages_total",
    "Messages sent to the dead letter queue",
    ["reason"],
  );
  private readonly lockWaits = new Histogram({
    name: "wallet_lock_wait_seconds",
    help: "Time spent waiting for the lock of a wallet",
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [this.registry],
  });
  private readonly lockTimeouts = this.counter(
    "wallet_lock_timeouts_total",
    "Requests that gave up waiting for the lock of a wallet",
  );
  // The two gauges below are the database's, not the process's: they read it on every scrape, and every instance reads the same rows. A scraper
  // that sums them across instances counts each event once per instance; it must take the maximum. When the read fails the gauges keep no value
  // for that scrape (a gauge that says 0 because it could not look would say "all published" at the worst moment) and the error is counted.
  private readonly databaseGauge = (name: string, help: string) =>
    new Gauge({
      name,
      help,
      registers: [this.registry],
      collect: () => this.readOutbox(),
    });
  readonly outboxLag = this.databaseGauge(
    "outbox_lag_seconds",
    "Age of the oldest event not yet published (database-wide: take the maximum across instances)",
  );
  readonly outboxPending = this.databaseGauge(
    "outbox_pending_total",
    "Events written and not yet published (database-wide: take the maximum across instances)",
  );
  readonly outboxPublished = this.counter(
    "outbox_published_total",
    "Events this instance published",
  );
  readonly outboxFailed = this.counter(
    "outbox_failed_total",
    "Events that can never be published as they are (too large, refused by the queue as the sender's fault)",
  );
  readonly outboxBatchSend = new Histogram({
    name: "outbox_batch_send_seconds",
    help: "Time of one SendMessageBatch call of the publisher",
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  readonly databaseActive = this.gauge(
    "database_admission_active",
    "Operations admitted to the main database pool",
  );
  readonly databaseQueued = this.gauge(
    "database_admission_queued",
    "Operations waiting for admission to the main database pool",
  );
  readonly databaseRejected = this.counter(
    "database_admission_rejected_total",
    "Operations refused before entering the main database pool",
  );
  readonly breakerOpen = this.gauge(
    "circuit_breaker_open",
    "1 while the circuit breaker of the database is open",
  );
  readonly reconciliationMismatches = this.counter(
    "reconciliation_mismatch_total",
    "Reconciliations that found a wallet that does not add up",
  );
  private readonly pendingResolutions = this.counter(
    "pending_resolved_total",
    "Looks of the worker at a transaction waiting for its reference, by how they ended",
    ["outcome"],
  );
  readonly consumerMessages = this.counter(
    "consumer_messages_total",
    "Messages of the commands queue by how they ended here",
    ["outcome"],
  );
  readonly consumerReceiveErrors = this.counter(
    "consumer_receive_errors_total",
    "Receives from the commands queue that failed (the loop waits and tries again)",
  );
  private readonly uniqueRetries = this.counter(
    "idempotency_unique_retry_total",
    "Claims that found their key already taken and answered from the stored row",
  );
  private readonly reversalViolations = this.counter(
    "reversal_unique_violation_total",
    "Times the single-reversal index caught what the rule had let through",
  );
  readonly collectErrors = this.counter(
    "metrics_collect_errors_total",
    "Scrapes in which a gauge could not read the database",
  );
  readonly httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "Latency of HTTP requests",
    labelNames: ["route", "method", "status"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private reader?: Reader;

  // Until the database is bound the two gauges keep their zero from the constructor: a process with no database has nothing waiting.
  bindDatabase(reader: Reader): void {
    this.reader = reader;
  }

  // One read per scrape for both gauges: each of them waits for it, because a gauge that did not wait would be rendered with the value of the
  // scrape before.
  private reading?: Promise<void>;
  private readOutbox(): Promise<void> {
    return (this.reading ??= this.queryOutbox().finally(() => {
      this.reading = undefined;
    }));
  }

  private async queryOutbox(): Promise<void> {
    if (!this.reader) return;
    try {
      const [row] = await this.reader.query<{ pending: number; lag: number }>(
        OUTBOX_GAUGES_SQL,
      );
      this.outboxPending.set(row!.pending);
      this.outboxLag.set(row!.lag);
    } catch {
      this.outboxPending.remove();
      this.outboxLag.remove();
      this.collectErrors.inc();
    }
  }

  constructor() {
    this.breakerOpen.set(0);
    this.outboxLag.set(0);
    this.outboxPending.set(0);
  }

  transaction(status: string, kind: string): void {
    this.transactions.inc({ status, kind });
  }
  replay(): void {
    this.replays.inc();
  }
  conflict(): void {
    this.conflicts.inc();
  }
  lockWait(seconds: number): void {
    this.lockWaits.observe(seconds);
  }
  lockTimeout(): void {
    this.lockTimeouts.inc();
  }
  pendingResolved(
    outcome: "PROCESSED" | "REJECTED" | "WAITING" | "GAVE_UP",
  ): void {
    this.pendingResolutions.inc({ outcome });
  }
  uniqueRetry(): void {
    this.uniqueRetries.inc();
  }
  reversalViolation(): void {
    this.reversalViolations.inc();
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}
