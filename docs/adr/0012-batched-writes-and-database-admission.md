# 0012. Group writes and bound work before the main pool

**Status:** accepted. The defaults of its pool and admission limits were changed by [0014](0014-pool-and-wal-budget.md); the rest stands.

## Context

The load bench reproduced seconds of latency and 503 responses as concurrency increased. Each balance-changing operation inserted its two events with separate SQL statements. Every successful SQS call also committed its own publication mark. The main pool limited connections, but its acquisition queue was unbounded across wallets. Wallet admission alone cannot bound work across many wallets.

## Decision

- Insert the events of one financial operation with one parameterized multi-row INSERT, in envelope order, on the operation's existing transaction. A failed insert rolls back both the financial effect and every event. There is no transaction held open around SQS.
- Keep at most `OUTBOX_PARALLELISM` sends or unacknowledged results in flight. Coalesce completed calls for up to 5 ms, or until the group reaches that limit, and combine their known successes into one publication mark. A fast call is acknowledged and its worker continues even if another call is still waiting. Settle every in-flight send and acknowledgement before returning, including on unexpected sender errors. Combine retries and permanent failures by their existing rules. Only `Successful` proves delivery. Unexpected sender errors leave their events leased for expiry; known successes from the other calls are recorded before propagating the error.
- Bound admission to the main pool across reads, ORM reads and complete transactions. Its active limit is `DB_POOL_MAX`, with at most `DB_QUEUE_MAX` waiters (64 by default) and `DB_QUEUE_WAIT_MS` waiting time (100 ms by default). A queued operation that expires never executes. Once admitted, an operation keeps the existing transaction and driver timeouts.
- Overload is `503 SERVICE_BUSY`, retryable with `Retry-After: 1`. It does not report an infrastructure failure or open the circuit breaker. The consumer retries it without counting a permanent message failure. Publisher connections and health probes remain separate.
- Expose active operations, queued operations and rejected admissions as `database_admission_active`, `database_admission_queued` and `database_admission_rejected_total`.

## Consequences

With 100 events packed into ten SQS calls and parallelism five, a cycle whose sends complete close together makes one claim and two acknowledgement statements instead of one claim and ten acknowledgements. A crash can now leave up to OUTBOX_PARALLELISM calls unmarked: up to 50 events at the defaults, rather than ten per call. The existing event ids, deduplication and lease recovery still apply. This deliberately revises the per-call acknowledgement decision in record 0011; it does not defer marks until an entire claim is sent.

A slow call does not hold acknowledgements of completed calls. An initial implementation used a barrier between waves: the first benchmark increased the backlog, so it was replaced by timed coalescing with continuously running workers. Request timeouts still bound each send. The regression tests cover a slow send concurrent with an unexpected failure, mixed success/retry/permanent results, and a crash before marking. The normal queue remains FIFO per wallet, with the partial-failure ordering limitation from record 0008 unchanged.

Admission protects response time by refusing excess work earlier. It does not create processing capacity, replace the database locks or limit the number of HTTP sockets. Requests waiting for their wallet admission hold no database-admission slot. Raw entity managers exposed by the test-support `em()` accessor are not admitted; the application's read side uses `reading()`.

Benchmark results and their limitations are recorded separately; none of these changes changes fsync or synchronous_commit.

## Shutdown regression found during verification

The restart-under-load test also failed on the unchanged baseline. A minimal real HTTP server reproduced the cause: calling `closeIdleConnections` once before `close` misses a response that becomes idle afterwards; with a 65-second keep-alive it can exceed the 20-second shutdown grace. During HTTP close, idle sockets are now swept every 25 ms until close completes. Active responses are not destroyed. `src/bootstrap/close-http.test.ts` reproduces that transition with a real request and `test/concurrency/c8-restart.spec.ts` verifies the service restarts under load. No shutdown timeout was lengthened.
