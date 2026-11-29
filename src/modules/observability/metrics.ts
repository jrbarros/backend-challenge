// The metrics of the service, in a registry of its own (never the global one, so two instances in one test process do not share counters).
// Every metric of the contract with the tests (TEST-DESIGN section 3) is registered at construction: a metric that is not exposed at all
// is an error to a client that reads it, and a zero must be a real zero. The methods are the ones the use cases call; the other metrics are
// public fields for the modules that own them (the consumer, the publisher, the health and the HTTP layer).
import { Counter, Gauge, Histogram, Registry } from 'prom-client';

export class AppMetrics {
  readonly registry = new Registry();
  private readonly counter = (name: string, help: string, labelNames: string[] = []) => new Counter({ name, help, labelNames, registers: [this.registry] });
  private readonly gauge = (name: string, help: string) => new Gauge({ name, help, registers: [this.registry] });

  private readonly transactions = this.counter('wager_transactions_total', 'Transactions that reached a state, by status and kind', ['status', 'kind']);
  private readonly replays = this.counter('idempotent_replays_total', 'Requests answered with the stored result of an earlier one');
  private readonly conflicts = this.counter('idempotency_conflicts_total', 'Requests refused because their key or external id belongs to another request');
  readonly retries = this.counter('retries_total', 'Messages given back to the queue to be tried again');
  readonly dlqMessages = this.counter('dlq_messages_total', 'Messages sent to the dead letter queue', ['reason']);
  private readonly lockWaits = new Histogram({
    name: 'wallet_lock_wait_seconds',
    help: 'Time spent waiting for the lock of a wallet',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [this.registry],
  });
  private readonly lockTimeouts = this.counter('wallet_lock_timeouts_total', 'Requests that gave up waiting for the lock of a wallet');
  readonly outboxLag = this.gauge('outbox_lag_seconds', 'Age of the oldest event not yet published (database-wide: take the maximum across instances)');
  readonly outboxPending = this.gauge('outbox_pending_total', 'Events written and not yet published (database-wide: take the maximum across instances)');
  readonly outboxPublished = this.counter('outbox_published_total', 'Events this instance published');
  readonly breakerOpen = this.gauge('circuit_breaker_open', '1 while the circuit breaker of the database is open');
  readonly reconciliationMismatches = this.counter('reconciliation_mismatch_total', 'Reconciliations that found a wallet that does not add up');
  private readonly uniqueRetries = this.counter('idempotency_unique_retry_total', 'Claims that found their key already taken and answered from the stored row');
  private readonly reversalViolations = this.counter('reversal_unique_violation_total', 'Times the single-reversal index caught what the rule had let through');
  readonly collectErrors = this.counter('metrics_collect_errors_total', 'Scrapes in which a gauge could not read the database');
  readonly httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Latency of HTTP requests',
    labelNames: ['route', 'method', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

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
