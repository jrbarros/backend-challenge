# Architecture

What was built, why, and where to look to check it. The statement of the challenge is `docs/CHALLENGE.md`; the design that came before the code is `docs/DESIGN.md` (in Portuguese); the decisions are in `docs/adr/README.md`, one record each; the tests of every requirement are in `docs/TEST-MATRIX.md`. This page says only what the repository holds: `test/meta/docs-truth.test.ts` fails when a file named here is not there.

## Summary

A wallet service for game providers. A provider sends a transaction (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) by HTTP or by an SQS FIFO queue; the service applies it to the wallet exactly once, records it in an append-only ledger, and publishes what happened to another queue.

One process plays the roles its `APP_ROLES` names, all four by default: `http` (the API), `consumer` (the commands queue), `publisher` (the outbox) and `worker` (the transactions that wait for their reference). Three replicas of the same image are the reference deployment, and every guarantee below holds with any number of them, because none of it is kept in the memory of a process.

```
HTTP ─────────────┐                                   ┌─> outbox ──> publisher ──> SQS events (FIFO)
                  ├─> ProcessWagerTransaction ─> one PostgreSQL transaction:
SQS commands ─────┘     admission by wallet             wallet (locked), inbox, transaction, ledger, outbox
  (consumer, breaker,   lock the wallet first           └─> wakes the transactions that waited for this one
   dead letters)        claim, decide, write                     └─> worker (scheduled) resolves them
```

The three ideas everything else follows from:

1. **One transaction, one lock order.** Every financial operation, whichever door it came through, locks its wallet row first and writes everything in the same database transaction: the transaction, the ledger entry, the new balance, the inbox row of the message and the events. Nothing is published, acknowledged or answered before the commit.
2. **The database is the last line.** The rules are enforced by the code and again by the schema (uniqueness, a non-negative balance, an immutable ledger, a balance that equals its ledger at every commit). A bug in the code is refused by the database instead of becoming money.
3. **What is not proved is not claimed.** Each decision below names the test that fails when it is broken.

## Decisions

| Decision | Code | How to verify | Record |
|---|---|---|---|
| Money is a `bigint` of cents in the code and `numeric(20,2)` in the database, read and written as a string; no `number` on the way | `src/shared/domain/money.ts` | `src/shared/domain/money.test.ts`, `test/meta/source-scans.test.ts` | 0003 |
| MikroORM v6 owns the pool, the entity manager of each operation and the transaction scope; the money path is explicit SQL on the transaction's own connection | `src/database/orm.ts`, `src/database/database.ts` | `test/integration/orm-dead-connections.test.ts`, `test/integration/app/database.test.ts` | 0001 |
| Every transaction sets its own lock, statement and idle timeouts in its first statement, and a deadlock victim is run again | `src/database/database.ts` | `test/integration/app/database.test.ts` | 0001 |
| One lock order: the wallet row first, `FOR NO KEY UPDATE`, before anything that refers to it is written | `src/modules/wallet/infrastructure/wallet.repository.ts`, `src/modules/wagering/application/process-wager-transaction.ts` | `test/integration/app/lock-order.test.ts`, `test/integration/schema/lock-order.test.ts`, `test/meta/source-scans.test.ts` | 0004 |
| Admission by wallet in memory: one transaction of a wallet at a time per process, a bounded queue, a bounded wait | `src/modules/wagering/application/wallet-admission.ts` | `src/modules/wagering/application/wallet-admission.test.ts`, `test/chaos/x5-pool.spec.ts` | 0004 |
| Idempotency is per provider, by key and by external id, over a hash of the business request; the claim is an `INSERT ... ON CONFLICT DO NOTHING` with no target | `src/modules/wagering/domain/idempotency.ts`, `src/modules/wagering/infrastructure/transaction.repository.ts` | `src/modules/wagering/domain/idempotency.test.ts`, `test/concurrency/c1-same-bet.spec.ts`, `test/integration/schema/transactions.test.ts` | 0005 |
| An HTTP replay or conflict is answered by one read, without waiting for the wallet; the queue has no such shortcut | `src/modules/wagering/application/process-wager-transaction.ts` | `test/integration/app/lock-order.test.ts`, `test/integration/consumer/inbox.test.ts` | 0005 |
| A rejection is a committed result, never an exception; a replay answers what was stored | `src/modules/wagering/application/finalize.ts` | `test/integration/app/process-wager.test.ts`, `test/integration/http/status-table.test.ts` | 0005 |
| The guarantees are in the schema: uniqueness, non-negative balance, a ledger nobody can change, transactions that never leave a final state | `src/database/migrations/0001_wallets_and_transactions.up.sql`, `src/database/migrations/0002_ledger.up.sql` | `test/integration/schema/transactions.test.ts`, `test/integration/schema/ledger.test.ts` | 0002 |
| At every commit the balance and the version of a wallet are those of its last ledger entry (a deferred constraint trigger) | `src/database/migrations/0003_wallet_ledger_consistency.up.sql` | `test/integration/schema/consistency.test.ts` | 0002 |
| The service runs as a role that cannot change the ledger, delete a transaction or run DDL; its password comes from the deployment | `src/database/migrations/0005_roles_and_grants.up.sql`, `src/database/migrator.ts` | `test/integration/schema/roles.test.ts` | 0002 |
| Migrations are versioned, reversible and applied under a lock; `down` refuses to drop data | `src/database/migrator.ts` | `test/integration/schema/migrator.test.ts`, `test/integration/schema/roundtrip.test.ts`, `test/meta/migrations-paired.test.ts` | 0002 |
| The business rule is one pure function from the wallet, the request and its reference to a decision | `src/modules/wagering/domain/settle-wager.ts` | `src/modules/wagering/domain/settle-wager.test.ts`, `test/meta/domain-purity.test.ts` | 0006 |
| A transaction is reversed at most once, by a reversal of any kind; a `REFUND` after a `WIN` is accepted | `src/modules/wagering/domain/settle-wager.ts`, `src/database/migrations/0001_wallets_and_transactions.up.sql` | `test/concurrency/c7-reference-first.spec.ts`, `test/integration/a5-bug-cases.test.ts` | 0006 |
| A transaction that arrives before its reference waits; whatever finishes the reference makes it due, and never resolves it inline | `src/modules/wagering/application/finalize.ts`, `src/modules/wagering/infrastructure/pending.repository.ts` | `test/integration/worker/resolve-pending.test.ts` | 0009 |
| A scheduled worker in every instance resolves what is due: a short lease, then the wallet and the row, oldest first | `src/modules/wagering/application/pending-worker.ts`, `src/modules/wagering/application/process-wager-transaction.ts` | `test/integration/worker/worker.test.ts`, `test/concurrency/c7-reference-first.spec.ts` | 0009 |
| The deadline of a waiting transaction is absolute and judged after its reference; an outage gives the deadlines a grace | `src/shared/domain/retry-policy.ts`, `src/modules/wagering/application/recovery-grace.ts` | `test/integration/worker/expiry.test.ts`, `test/chaos/x7-ttl-after-outage.spec.ts` | 0009 |
| The inbox row of a message is written in the financial transaction, after the wallet is locked | `src/modules/messaging/infrastructure/inbox.repository.ts`, `src/modules/wagering/application/process-wager-transaction.ts` | `test/integration/consumer/inbox.test.ts`, `test/concurrency/c5-crash-after-commit.spec.ts` | 0007 |
| The consumer sorts failures into four classes; only failures of the message itself are counted, in the database | `src/modules/messaging/application/consumer-errors.ts`, `src/modules/messaging/application/command-consumer.ts`, `src/modules/messaging/infrastructure/message-failures.repository.ts` | `src/modules/messaging/application/consumer-errors.test.ts`, `test/integration/consumer/retry-dlq.inproc.ts` | 0007 |
| A dead letter is sent first and the origin deleted after; a dead letter queue that is out loses nothing | `src/modules/messaging/application/dead-letter.ts` | `test/integration/consumer/retry-dlq.inproc.ts` | 0007 |
| A circuit breaker fed only by infrastructure failures, with a probe on a connection of its own | `src/database/circuit-breaker.ts` | `src/database/circuit-breaker.test.ts`, `test/integration/consumer/breaker.test.ts`, `test/chaos/x1-pg-drop.spec.ts`, `test/chaos/x2-pg-freeze.spec.ts` | 0007 |
| Events are written in the financial transaction and published by leases; no transaction is open around a send | `src/modules/messaging/infrastructure/outbox.repository.ts`, `src/modules/messaging/infrastructure/outbox-claim.repository.ts`, `src/modules/messaging/application/outbox-publisher.ts` | `test/integration/outbox/claim.test.ts`, `test/integration/outbox/publisher.test.ts`, `test/integration/outbox/hung-sqs.test.ts`, `test/concurrency/c6-two-publishers.spec.ts` | 0008 |
| Every request to a queue has a time limit that is enforced: a request that never answers ends | `src/modules/messaging/application/sqs-client.ts` | `src/modules/messaging/application/sqs-client.test.ts`, `test/integration/outbox/publisher.test.ts` | 0011 |
| The plan of a claim does not depend on the statistics (each step can use one index) and what it reads does not depend on the backlog (heads are looked for among the oldest events and among the first wallets, a bounded number of each); a call to the events queue carries up to ten events of several wallets and never splits a wallet; a cycle that publishes nothing is followed by a pause that grows | `src/modules/messaging/infrastructure/outbox-claim.repository.ts`, `src/database/migrations/0006_outbox_claim_index.up.sql`, `src/modules/messaging/application/outbox-publisher.ts`, `src/modules/messaging/application/batch-sender.ts` | `test/integration/outbox/claim.test.ts`, `test/integration/outbox/publisher.test.ts`, `test/integration/outbox-batch-adapter.test.ts` | 0011 |
| Events of a balance change share one INSERT; promptly completed SQS calls share acknowledgements without blocking fast calls behind a slow one | `src/modules/wagering/application/finalize.ts`, `src/modules/messaging/application/outbox-publisher.ts` | `test/integration/outbox/write.test.ts`, `src/modules/messaging/application/outbox-publisher.test.ts` | 0012 |
| The main database pool has bounded admission across wallets, with early overload refusal that does not open the breaker | `src/database/admission.ts`, `src/database/database.ts` | `src/database/admission.test.ts`, `test/integration/app/database.test.ts`, `test/integration/http/catalog-table.test.ts` | 0012 |
| The publisher has connections of its own: requests that hold every connection of the instance do not hold the events | `src/bootstrap/create-app.ts`, `src/config/config.ts` | `test/chaos/x5-pool.spec.ts` | 0011 |
| `Successful` is the only proof that an event was delivered | `src/modules/messaging/application/batch-sender.ts` | `test/integration/outbox-batch-adapter.test.ts` | 0008 |
| Published events and old inbox rows are purged in batches; an unpublished event is never deleted | `src/modules/messaging/application/retention-job.ts`, `src/modules/messaging/infrastructure/retention.repository.ts` | `test/integration/outbox/retention.test.ts`, `test/integration/schema/messaging.test.ts` | 0008 |
| Errors are a catalog: a stable code, a status, and whether sending again can help; no internal text leaves the service | `src/shared/errors.ts`, `src/shared/http/problem.filter.ts` | `src/shared/errors.test.ts`, `test/integration/http/catalog-table.test.ts`, `test/integration/http/edge-table.test.ts` | |
| Reconciliation is one read-only statement over the wallet and its ledger | `src/modules/wallet/application/reconcile-wallet.ts` | `test/integration/http/reconcile.test.ts`, `test/integration/app/reconcile-wallet.test.ts` | |
| The objects of an instance are wired by hand in one place, by role, and connect to nothing at the start | `src/bootstrap/create-app.ts`, `src/config/config.ts` | `test/integration/app/boot.test.ts`, `src/config/config.test.ts` | |
| Shutdown is a handler of our own: readiness down, then the loops, the server and the pool in order, with a watchdog | `src/bootstrap/shutdown.ts` | `src/bootstrap/shutdown.test.ts`, `test/chaos/x6-shutdown.spec.ts` | 0007 |
| Failure hooks exist only under `NODE_ENV=test`, and the boot refuses them anywhere else | `src/shared/fault-injector.ts`, `src/config/config.ts` | `test/integration/consumer/fault-hooks.test.ts`, `test/meta/capabilities.test.ts` | 0007 |
| A log line has typed fields: ids and codes, never an amount, a balance, a player or a payload | `src/shared/logger.ts` | `src/shared/logger.test.ts`, `test/integration/http/metrics-health.test.ts` | |
| Metrics live in a registry of the instance; the two gauges of the database read it on every scrape and never invent a zero | `src/modules/observability/metrics.ts` | `test/integration/http/metrics-health.test.ts` | |
| The pool is bounded everywhere: a wait for a connection, a query limit on the client, and a client that timed out is not handed out again | `src/database/orm.ts`, `src/database/database.ts` | `test/chaos/x5-pool.spec.ts`, `test/integration/app/pool-idle.test.ts` | 0001 |
| Authentication is a port and a guard that refuses nobody | `src/modules/auth/noop-guard.ts`, `src/modules/auth/provider-identity.port.ts` | `test/integration/auth/noop.test.ts` | 0010 |
| The system runs from one compose file: the migrations as the owner once, then the replicas | `docker-compose.yml`, `Dockerfile` | `scripts/compose-smoke.ts` | |

## ORM, the mapping of `Money` and the transaction strategy

The challenge asks for these three to be justified.

**MikroORM v6** (the preferred option of the statement), with knex and `pg` underneath. Version 6 and not 7 because the pool has to keep serving when a backend dies in the middle of a transaction, and that is proved for version 6: `test/integration/orm-dead-connections.test.ts` does that to version 6 (six backends killed mid-transaction against a pool of two, and an idle client killed) and the pool serves again at once. Version 7 with Kysely was not adopted because the same was not proved of it.

**What the ORM does and does not do.** It owns the pool, one forked entity manager per operation, and the transaction scope (`em.transactional`). The entities are declared (`src/database/entities.ts`) and the read side uses them. The money path does not go through the unit of work: it is SQL written out in the repositories and run on the transaction's own connection with bound parameters. The reason is that the order of the statements *is* the design here (the wallet lock before any insert, the claim before the decision), and a unit of work decides that order by itself at flush time. `LockMode` is not used for the same reason and one more: the lock this design needs is `FOR NO KEY UPDATE` (see the next section), which `LockMode.PESSIMISTIC_WRITE` does not produce (it emits `FOR UPDATE`).

**`Money`** is a value object over a `bigint` of cents with a currency of three capital letters. It is built from a decimal string with at most two decimal places, and gives a decimal string back; arithmetic on two currencies is a domain error; nothing in it goes through `number` (a test reads the file to make sure). In the database a money column is `numeric(20,2)` with a three-letter currency column beside it, and the driver hands `numeric` over as a string, so no value is ever a float on the way in or out. The schema checks the scale and the sign again.

**Transactions.** One financial operation is one database transaction at `READ COMMITTED`, serialised per wallet by a row lock. A higher isolation level would add retries without adding a guarantee: everything a decision reads (the balance, the reference, whether it was reversed) belongs to the wallet whose lock is held. `Database.transaction` sets the timeouts of the transaction in its first statement, tries a deadlock victim up to three times in all, and turns what the driver throws into errors by what they mean (a lock that did not come, a database that is not there, a rule of the schema).

## The lock order and idempotency

Every financial operation does the same things in the same order (`src/modules/wagering/application/process-wager-transaction.ts`):

1. HTTP only: look the request up by its key and its external id, with no lock. A replay or a conflict is answered here and never waits for a wallet.
2. Admission by wallet, in memory: one transaction of a wallet runs at a time in a process, the next ones wait in a bounded queue for a bounded time, and what does not fit is answered `WALLET_BUSY` (503). It is an optimisation that keeps a stuck wallet from taking every connection of the pool; the guarantee is the next step.
3. `BEGIN`, and the timeouts of the transaction.
4. The wallet row, `FOR NO KEY UPDATE`. Nothing that refers to the wallet is written before this.
5. Queue only: the inbox row of the message. A message seen before with the same content is answered from what its request stored.
6. The claim: `INSERT ... ON CONFLICT DO NOTHING` with no conflict target, so either unique index answers. No row inserted means someone holds the key or the external id: read again, under the lock, and classify.
7. The decision, a pure function.
8. The writes: the final state of the transaction, the ledger entry and the wallet when there is an effect, the events, and the wake-up of whoever waited for this transaction. On APPLY these are five independent data-modifying CTEs in one call, after the lock and claim, with each required affected-row count checked (record 0013).
9. `COMMIT`, and only then the answer or the acknowledgement.

**Why `FOR NO KEY UPDATE` and why first.** An `INSERT` of a row with a foreign key to the wallet takes `FOR KEY SHARE` on the wallet row. If two transactions insert first and lock after with `FOR UPDATE`, each holds a share that blocks the other's lock: a deadlock, on every pair of concurrent requests for one wallet. `test/integration/schema/lock-order.test.ts` reproduces it. Locking first removes it, and `FOR NO KEY UPDATE` does not conflict with `FOR KEY SHARE`, so it stays safe if the order is ever broken by mistake. A scan of the sources refuses a plain `FOR UPDATE` anywhere.

**Idempotency** is two unique indexes, `(provider_id, idempotency_key)` and `(provider_id, external_transaction_id)`, and a hash of the nine business fields of the request (`v1:` and the SHA-256 of their canonical JSON), the same function for HTTP and the queue. The same key with the same hash is a replay and is answered with what was stored; with another hash it is `IDEMPOTENCY_CONFLICT`; an external id used again under another key is `EXTERNAL_TRANSACTION_CONFLICT`. Nothing about it is in memory: after every process is killed and started again, an old request is still answered with its stored result (`test/concurrency/c8-restart.spec.ts`).

## The guarantees of the schema

Section 5 of the statement asks for uniqueness, immutability and non-negativity in the schema. Each is one object of the database, and each has a test that attacks it with raw SQL, as the owner and as the runtime role (`test/integration/schema/`):

- `wallets`: `balance >= 0`, one wallet per player and currency, a version that starts at 1.
- `wager_transactions`: the two unique indexes of idempotency; checks of kind, status and amount; a trigger that refuses any change to a transaction in a final state and any change to what identifies one; no delete and no truncate.
- `uq_tx_single_reversal`: a partial unique index over the reference of a processed `REFUND` or `ROLLBACK`, with a check that a processed reversal always has its reference resolved.
- `wallet_ledger_entries`: append-only by trigger (not even the owner can update, delete or truncate), arithmetic checked row by row (`balance_after = balance_before ± amount`), one entry per wallet and version, and composite foreign keys that tie the entry to the wallet, the currency and the amount of its transaction.
- A deferred constraint trigger: at `COMMIT`, the balance and the version of every wallet the transaction touched must be those of its last ledger entry. Moving a balance without an entry, or writing an entry without moving the balance, fails the commit.
- `outbox_messages`: `seq` is an identity assigned by the database; what an event says cannot change; an unpublished event cannot be deleted.
- The runtime role `wagering_app` has no `UPDATE` or `DELETE` on the ledger, no `DELETE` on transactions and no DDL.

## Reversals and transactions that wait

A `REFUND` reverses a `BET`; a `ROLLBACK` reverses a `BET`, a `WIN` or a `REFUND`. A reversal must have the amount of what it reverses and belong to the same provider, player, wallet, currency and round, and a transaction is reversed at most once, by a reversal of any kind (records 0006 and 0009).

A reversal, a `WIN` or a `LOSS` that arrives before the transaction it refers to is stored as `PENDING_REFERENCE` and answered 202. The transaction that later finishes the reference, as `PROCESSED` or as `REJECTED`, makes the waiting ones due in its own commit, and a worker that runs in every instance resolves them in a transaction of their own, under the wallet lock, oldest first. If the reference never comes, the wait ends by time (one hour by default): `REFERENCE_NOT_FOUND` when it is absent, `REFERENCE_NOT_READY` when it exists and is itself still waiting. A reference that did arrive resolves its dependent even after the deadline, and after an outage the deadlines get ten more minutes before anything is judged.

## The consumer, the breaker and the dead letters

A command from the queue is the same request as an HTTP body, read by the same schemas and decided by the same use case. What differs is what a failure means (record 0007):

- A **business** answer (a rejection, a wallet that does not exist) is acknowledged: it is a result.
- A **permanent** failure (a body that cannot be read, a conflicting key or message id, a broken invariant) goes to the dead letter queue with its code, and the origin is deleted only after that send succeeded.
- A **transient** failure (a lock, a busy wallet, a database that is out, a handler that ran out of time) goes back to the queue with a backoff and is not counted against the message.
- An **unknown** failure goes back and is counted, in a table, so the count survives a restart and is the same in every instance; at eight the message goes to the dead letters as `TRANSIENT_EXHAUSTED`, with no `FAILED` row and its key still free.

While the database is out, the consumer receives nothing: a circuit breaker opens on the first infrastructure failure (from HTTP or from the consumer), probes the database on a connection of its own, and closes by itself. A message is deleted only after its transaction committed; a consumer killed between the commit and the delete leaves a message that comes back and is answered by the inbox as a duplicate, with no second effect.

## The outbox and its lease

Every event is a row written in the financial transaction, so it exists exactly when the effect does. A publisher claims rows with a lease in one statement (the contiguous pending prefix of each wallet, so nothing is sent past an event that has to wait; it reads a bounded number of rows however much is pending; it uses connections of its own, so it does not wait behind the requests for one), sends them outside any transaction with `SendMessageBatch`, in calls of up to ten events that never split a wallet, and marks as published only the entries SQS names as `Successful`. A publisher that dies leaves a lease that ends, and the events go again with the same ids; a call that never answers ends at its time limit and counts as failed; a queue that takes nothing is waited out with a growing pause (records 0008 and 0011).

Delivery is **at least once**, and the order of first delivery is the order of commit per wallet. A consumer of the events removes duplicates by `eventId` and can order by `walletVersion`.

## Failure taxonomy

Every answer that is not a success carries a stable `errorCode`, and `retryable` says whether sending the same request again can help. Errors are `application/problem+json`; a rejection is a result, with the body of a transaction.

| Class | HTTP | Stored | Codes | `retryable` |
|---|---|---|---|---|
| Validation | 400 | nothing | `INVALID_PAYLOAD`, `INVALID_MONEY`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_KIND`, `INVALID_CURSOR` | no |
| Conflict | 409 | nothing | `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`, `WALLET_ALREADY_EXISTS`, `MESSAGE_ID_CONFLICT` (queue only) | no |
| Business rejection | 422 | the transaction, `REJECTED`, with its code | `INSUFFICIENT_FUNDS`, `REVERSAL_WOULD_OVERDRAW`, `CURRENCY_MISMATCH`, `PLAYER_WALLET_MISMATCH`, `BALANCE_LIMIT_EXCEEDED`, `REFERENCE_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_NOT_PROCESSED`, `AMOUNT_MISMATCH`, `ALREADY_REVERSED`, `REFERENCE_NOT_FOUND`, `REFERENCE_NOT_READY` | no: the same request gets the same answer |
| Not found | 422 on a submission, 404 on a read | nothing | `WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND`, `ROUTE_NOT_FOUND` | no |
| Transient | 503 with `Retry-After: 1` | nothing | `LOCK_TIMEOUT`, `WALLET_BUSY`, `SERVICE_BUSY`, `DEPENDENCY_UNAVAILABLE`, `TRANSIENT_DB_ERROR` | yes |
| Broken invariant | 500 | the transaction, `FAILED` | `INTERNAL_INVARIANT_VIOLATION` | no |
| Unknown | 500 | nothing | `INTERNAL_ERROR` | no |

The codes are `src/shared/errors.ts` and `src/shared/domain/failure-codes.ts`; `test/integration/http/catalog-table.test.ts` has one request per code.

## Interpretations

The statement asks that any additional interpretation be written down. These are the ones the code makes:

1. A transaction is reversed at most once: one `PROCESSED` reversal per referenced transaction, whether it is a `REFUND` or a `ROLLBACK`. After `BET`, `REFUND`, a `ROLLBACK` of the same `BET` is `ALREADY_REVERSED`.
2. A `REFUND` or a `ROLLBACK` must carry exactly the amount of the transaction it reverses (`AMOUNT_MISMATCH`). Partial reversals do not exist.
3. A transaction whose reference is itself waiting waits too. At the deadline, a reference that never arrived is `REFERENCE_NOT_FOUND` and one that exists and has not finished is `REFERENCE_NOT_READY`; a reference that was rejected or failed is `REFERENCE_NOT_PROCESSED`.
4. A submission for a wallet that does not exist is 422 `WALLET_NOT_FOUND`, stores nothing and reserves no key: the same request succeeds once the wallet exists.
5. A `REFUND` of a `BET` that also has a `WIN` is accepted: the `WIN` is reversed by its own `ROLLBACK`.
6. A replay answers the stored state, with the balance the request saw when it ended, not the balance of now.
7. `FAILED` is stored only for a known violation of an invariant. The statement calls it a permanent error of the infrastructure. The state is terminal and a replay answers what is stored, so an error stored as `FAILED` is the answer to every later retry of that request: only an error that no retry can get past is stored. A transient or unknown error is never stored as `FAILED`: over HTTP an unknown error is a 500 that is not retryable, over the queue it is retried eight times and then dead-lettered. The worker of waiting transactions never writes `FAILED`.
8. The wait for a reference ends by time, not by a number of attempts: one hour from the request, judged after the reference, with a grace of ten minutes after an outage.
9. A wallet opened with a balance above zero has an `OPENING` transaction and a credit entry at version 1, and the two events of any applied transaction that changes a balance: `WagerTransactionProcessed` (its provider is `internal`) and `WalletBalanceChanged`. A wallet opened at zero has no transaction, no entry and no event, and its first movement is version 2.
10. A `LOSS` may carry any amount from zero up, moves nothing and has no ledger entry.
11. A `WIN` or a `LOSS` that names a reference must name a `BET` of the same provider, player, wallet, currency and round; a `BET` that names a reference is accepted and the reference is ignored.
12. A request in another currency than its wallet is stored as `REJECTED` with `CURRENCY_MISMATCH` and the currency it asked for; the balance its replay shows is in the currency of the wallet.

## When PostgreSQL or SQS is out

Neither outage may duplicate an effect, lose a confirmed event, spin in a loop or need a restart. What each looks like from outside:

- **PostgreSQL out.** A request is answered 503 with `Retry-After: 1`, never 500 and never accepted without being stored; the same `Idempotency-Key` sent again settles "committed, answer lost". `/health/live` stays 200 and `/health/ready` is 503. The breaker opens, the consumer stops receiving (the messages stay in the queue, nothing goes to the dead letters), and the publisher and the worker wait with a growing pause. When it is back everything resumes by itself, and each command is applied once. A frozen server, which answers nothing at all, is bounded by a query limit on the client and by the time limit of a handler.
- **SQS out.** HTTP does not depend on it: bets are still `PROCESSED`. Events pile up in the outbox, `outbox_lag_seconds` grows, and they leave in order when the queue is back. `/health/ready` is 503 for an instance with the consumer or the publisher role, as the statement asks; the body says which dependency is down.
- **Both, in any order of return**: the process stays alive and comes back by itself.

The specs that do this to three real processes through TCP proxies are `test/chaos/`.

## Authentication

Not built: the statement gives it no points and accepts a documented decision with an explicit extension point. A guard on every route asks `ProviderIdentityPort` who is calling and refuses nobody; the port that ships knows nobody. The design it is cut for (an external OpenID Connect provider, `client_credentials` per game provider, a `provider_id` claim bound to the body, failing closed with 503 when the keys cannot be fetched) is record 0010 in `docs/adr/0010-auth-port.md`. Until it is implemented the service must sit behind something that authenticates.

## Observability

- **Logs**: one JSON line per event (`src/shared/logger.ts`), with the correlation id of the request or of the message. The fields a line may carry are a type: ids and codes. An amount, a balance, a player or a payload cannot be logged by mistake, and a test reads every line of a run to check.
- **Metrics** at `/metrics`, in Prometheus format: transactions by status and kind, replays, idempotency conflicts, lock waits (`wallet_lock_wait_seconds`) and lock timeouts, consumer messages by outcome, retries, dead letters by reason, `outbox_pending_total`, `outbox_lag_seconds`, events published and failed, `pending_resolved_total` by outcome, reconciliation mismatches, `circuit_breaker_open`, HTTP latency by route pattern, and one counter for each safety net that should never fire (`idempotency_unique_retry_total`, `reversal_unique_violation_total`). The two gauges of the outbox read the database: across instances take their maximum, not their sum.
- **Health**: `/health/live` depends on nothing; `/health/ready` checks PostgreSQL, the breaker and, by role, the commands queue and the events queue, and is 503 with the list when one is down or the instance is draining.
- **Reconciliation**: `POST /wallets/:id/reconciliation` recomputes a wallet from its ledger in one statement and says whether it adds up. It never repairs. It is linear in the entries of the wallet.

## Limitations

What is not built, not run or not promised:

- **Authentication** is a port and a guard that refuses nobody (record 0010). Anyone who reaches the port can act for any provider.
- **No mutation testing of the application.** There is no catalog of mutants for `src/`. The catalog of the test tools (`test/mutation/support.json`) exists and was not run to the end. Where this page says a test "fails when the decision is broken", that was checked by hand for the cases named in the records, not by mutation.
- **Experiments E1, E3, E4 and E7 of the design were not made**: claiming the key before locking the wallet against the order that was built, under a burst of duplicates (E1; the load report has that burst for the order that was built only); the cost of the deferred trigger on a hot wallet with a long ledger (E3); the admission by wallet switched on and off (E4); and how the emulator reports a partially failed batch (E7, which would say nothing about AWS).
- **No partial reversal**: a reversal is of the whole amount.
- **The ledger is single-entry per wallet**, not double-entry: there is no counter-account, so the service cannot say where the money of a `WIN` came from. The invariant it keeps is that a balance is the sum of its own entries.
- **No distributed tracing**: logs carry a correlation id; there is no OpenTelemetry.
- **Order of publication** is per wallet and exact for the first delivery; after a partial failure of a batch the events of the next claim may interleave with a retry. Consumers order by `walletVersion` and deduplicate by `eventId`.
- **A hot wallet** is served one transaction at a time: its ceiling is the time of one commit. More replicas do not raise it.
- **The outbox goes as fast as the queue takes events.** With connections of its own a publisher keeps up with a saturated instance: with 128 users against three instances, between 81 and 4 600 events were pending after 47 seconds, where 27 000 to 38 000 had been before. What is left of its cycle is mostly the calls to the queue, 50 to 72 ms each under load on the emulator, and in the full load run the outbox is still 19 and 38 seconds behind while the instances are saturated, up to date again right after. Publishing while the requests run costs them some throughput: about 800 to 850 requests a second with everything published (606 in one run of four), 1 008 with the queue answering at once. Record 0011 has the measurements.
- **What a claim looks at is bounded, so an event that is due can wait behind events that are not.** A claim looks for the first event of each wallet among the five hundred oldest pending events and in the first five hundred wallets that have something pending. After an outage of the queue the oldest events wait for their next attempt, a minute at most, and what is behind them and outside those wallets waits with them.
- **One wallet is published ten events at a time**, one call after the other. A wallet that takes 300 requests a second, about 590 events, is kept up with; where its ceiling is was not measured.
- **Admission gauges, not driver pool gauges**: `database_admission_active`, `database_admission_queued` and `database_admission_rejected_total` now show saturation before the main pool (record 0012). Actual driver connections and the publisher pool still have no gauges: `/metrics` does not say how many connections are in use or waited for, of the requests' pool or of the publisher's. It took a tracer to see that the publisher was waiting. A pool that is too small, or one that lost connections, shows only as `DEPENDENCY_UNAVAILABLE` answers with PostgreSQL up.
- **A request to the queue that times out may have been accepted.** The publisher sends those events again and the queue removes the duplicates by the id of the event; a receive of the consumer that is cut at its limit delays the messages it was being given by their visibility timeout.
- **A reference that arrives after its dependent was rejected** revives nothing: the provider sends the reversal again as a new transaction.
- **A poison message that fails for an unknown reason** holds its own wallet's group for the eight attempts, minutes with the default backoff; other wallets are not held.
- **An outage longer than the retention of the commands queue** loses messages in SQS: the retention is to be set to the maximum.
- **`/health/ready` takes an instance out of rotation when only SQS is down**, although HTTP still works; the statement asks for it.
- **Losing commits in an asynchronous failover of PostgreSQL** is outside what the application can prevent.
- **A local accept queue**: on macOS a single process refuses or resets connections when more than about 128 are opened at the same instant (`kern.ipc.somaxconn`). It was measured with a bare HTTP server; a client that opens connections at that rate against one local replica sees connection errors that the service never saw.
- **The load numbers** are of one laptop, with the generator on the same machine, the queue emulated, and the database and the queue in the virtual machine of Docker Desktop: under load that machine and Docker's network process use more than six cores while PostgreSQL uses a third of one, so what is measured is mostly the path between the service and its containers (`docs/LOAD-TEST.md` says what cannot be concluded).

## Risks

| Risk | What would show it | When to revisit |
|---|---|---|
| A hot wallet becomes the bottleneck | `wallet_lock_wait_seconds` p99 above 100 ms, or `WALLET_BUSY` answers outside a burst | measure what a commit of that wallet costs, the deferred trigger first (E3), before changing anything |
| The single-reversal index or the idempotency index fires | `reversal_unique_violation_total` or `idempotency_unique_retry_total` above zero | each is a rule the lock should have made impossible: find how the rule was bypassed |
| The outbox falls behind | `outbox_lag_seconds` growing while SQS is up | time the calls to the queue (`outbox_batch_send_seconds`): if they are slow the queue is the limit; if they are not, more connections for the publisher (`OUTBOX_DB_POOL_MAX`) or instances that only publish (record 0011) |
| Waiting transactions pile up | `pending_resolved_total{outcome="GAVE_UP"}` growing with no outage | a row whose resolution keeps failing: read the `pending_resolution_failed` lines |
| The pool is too small for the replica | `SERVICE_BUSY` and growing admission rejections, or `DEPENDENCY_UNAVAILABLE` with PostgreSQL up | inspect admission gauges and timings before changing `DB_POOL_MAX`; raising it can reduce throughput |
| An upgrade of the ORM or of `pg` changes how a dead connection is handled | `test/integration/orm-dead-connections.test.ts` and `test/chaos/x5-pool.spec.ts` | before any upgrade of either |
| The emulator stops behaving like the queue the tests assume | `test/chaos/x8-emulator-sentinel.spec.ts` | when the pinned image is changed |
| Reconciliation of a very long ledger is slow | the latency of `POST /wallets/:id/reconciliation` | checkpoints of the ledger, so a run starts from the last verified entry |

