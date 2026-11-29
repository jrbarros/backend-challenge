# Test matrix

What the challenge asks to be tested, and the test that does it. A row names a file and the beginning of a test's title; `test/meta/docs-truth.test.ts` fails when a file or a title of this page no longer exists. The statement of the challenge is `docs/CHALLENGE.md`, and its sections are cited as §n.

The suite runs against a real PostgreSQL and a real SQS emulator in containers (`docker-compose.test.yml`), and the concurrency and chaos specs run the service as separate operating-system processes. Nothing replaces the database or the queue with a mock: `test/meta/no-mocks.test.ts` checks it.

## Unit tests (§13)

| Requirement                                         | File                                               | Test                                                                                           |
| --------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `Money`: scale, rounding, invalid inputs            | `src/shared/domain/money.test.ts`                  | "Money.from accepts the amounts of the contract, up to 16 integer digits"                      |
|                                                     | `src/shared/domain/money.test.ts`                  | "Money.from refuses what is not a string, and a currency that is not three capital letters"    |
|                                                     | `src/shared/domain/money.test.ts`                  | "add, subtract and negate are exact: 0.10 + 0.20 is 0.30"                                      |
|                                                     | `src/shared/domain/money.test.ts`                  | "sums above 2^53 cents keep every cent"                                                        |
|                                                     | `src/shared/domain/money.test.ts`                  | "no path of Money goes through number"                                                         |
| Invariants of the `Wallet`                          | `src/modules/wallet/domain/wallet.test.ts`         | "open: the wallet starts at version 1 with the initial balance"                                |
|                                                     | `src/modules/wallet/domain/wallet.test.ts`         | "a debit above the balance is INSUFFICIENT_FUNDS and changes nothing"                          |
|                                                     | `src/modules/wallet/domain/wallet.test.ts`         | "over 500 random credits and debits the balance never goes negative"                           |
|                                                     | `src/modules/wallet/domain/wallet.test.ts`         | "a ledger entry cannot be changed"                                                             |
| Rules of `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK` | `src/modules/wagering/domain/settle-wager.test.ts` | "BET debits, and with too little balance is INSUFFICIENT_FUNDS"                                |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "WIN credits, with no reference or with the BET of the same round"                             |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "LOSS moves nothing, with an amount of 0.00 or more"                                           |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "REFUND credits the BET it refers to and refers to nothing else"                               |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "ROLLBACK reverses a BET, a WIN or a REFUND and nothing else"                                  |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "a reference that has been reversed already, by any kind, is ALREADY_REVERSED"                 |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "a reversal must be of exactly the amount of its reference"                                    |
| Currency conflict (§6.1)                            | `src/shared/domain/money.test.ts`                  | "every binary operation on two currencies is a domain error"                                   |
|                                                     | `src/modules/wallet/domain/wallet.test.ts`         | "another currency is CURRENCY_MISMATCH for debit and credit, and changes nothing"              |
|                                                     | `src/modules/wagering/domain/settle-wager.test.ts` | "a request in another currency than its wallet is CURRENCY_MISMATCH, whatever the kind"        |
| Idempotency key with a diverging payload            | `src/modules/wagering/domain/idempotency.test.ts`  | "every business field changes the hash"                                                        |
|                                                     | `src/modules/wagering/domain/idempotency.test.ts`  | "classification 4: only the key found is a REPLAY with the same hash and IDEMPOTENCY_CONFLICT" |
|                                                     | `src/modules/wagering/domain/idempotency.test.ts`  | "an HTTP-shaped request and an SQS-shaped one give the same hash"                              |

## Integration tests (§13), with PostgreSQL and SQS in containers

| Requirement                                                       | File                                            | Test                                                                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Migrations: versioned and reversible                              | `test/integration/schema/roundtrip.test.ts`     | "up, down all and up again give the same catalog"                                                                    |
|                                                                   | `test/integration/schema/migrator.test.ts`      | "two concurrent ups apply each migration once"                                                                       |
| Constraints: non-negative balance, uniqueness                     | `test/integration/schema/transactions.test.ts`  | "wallet: one per player and currency"                                                                                |
|                                                                   | `test/integration/schema/transactions.test.ts`  | "idempotency: the same key twice under one provider is refused"                                                      |
|                                                                   | `test/integration/schema/transactions.test.ts`  | "reversal: a REJECTED reversal does not take the place"                                                              |
| Constraints: the ledger is immutable                              | `test/integration/schema/ledger.test.ts`        | "ledger: an entry cannot be updated, deleted or truncated, not even by the owner"                                    |
|                                                                   | `test/integration/schema/roles.test.ts`         | "as the app: the ledger cannot be updated, deleted, truncated or have its trigger switched off"                      |
| Constraints: the balance is what the ledger says, at every commit | `test/integration/schema/consistency.test.ts`   | "moving the balance without an entry fails at COMMIT and leaves the old state"                                       |
|                                                                   | `test/integration/schema/consistency.test.ts`   | "an entry without the wallet moving fails at COMMIT and leaves no entry"                                             |
| Atomicity of wallet, ledger, inbox and outbox                     | `test/integration/app/process-wager.test.ts`    | "BET: debits the wallet, writes the entry and the two events, and answers the balance it left"                       |
|                                                                   | `test/integration/app/process-wager.test.ts`    | "atomicity: when "                                                                                                   |
|                                                                   | `test/integration/consumer/fault-hooks.test.ts` | "I-2.3: with fail_before_commit a BET rejects with InjectedFault and leaves no transaction"                          |
|                                                                   | `test/integration/consumer/inbox.test.ts`       | "a first delivery writes the effect and one inbox row, with the hash of the envelope"                                |
| Inbox and redelivery                                              | `test/integration/consumer/inbox.test.ts`       | "the same message again is a duplicate delivery: the same transaction, a replay, no second effect and no second row" |
|                                                                   | `test/integration/consumer/inbox.test.ts`       | "the same message id with another amount, or with another key, is MESSAGE_ID_CONFLICT and writes nothing"            |
|                                                                   | `test/integration/consumer/inbox.test.ts`       | "two deliveries of one message at the same time, from two processes, have one effect"                                |
| Concurrent publishers                                             | `test/integration/outbox/claim.test.ts`         | "concurrent claimers: eight claims at once over 300 events take no row twice"                                        |
|                                                                   | `test/integration/outbox/publisher.test.ts`     | "I-4.1: two publishers over one outbox publish 200 events of 20 aggregates"                                          |
|                                                                   | `test/integration/outbox/publisher.test.ts`     | "I-4.5: three wallets of thirty events, written interleaved and published by two publishers"                         |
|                                                                   | `test/integration/outbox-batch-adapter.test.ts` | "an entry that Successful names is delivered"                                                                        |
| Retry and DLQ                                                     | `test/integration/consumer/retry-dlq.inproc.ts` | "I-5.1: an unknown failure is counted and given back with a backoff"                                                 |
|                                                                   | `test/integration/consumer/retry-dlq.inproc.ts` | "I-5.2: a permanent error goes to the dead letters with its code and the id of the source"                           |
|                                                                   | `test/integration/consumer/retry-dlq.inproc.ts` | "I-5.3: at the limit of failures the message goes to the dead letters as TRANSIENT_EXHAUSTED"                        |
|                                                                   | `test/integration/consumer/retry-dlq.inproc.ts` | "I-5.5: with the dead letters out of reach a permanent error leaves the origin in the queue"                         |
| Recovery after a restart                                          | `test/integration/worker/worker.test.ts`        | "I-6.1 an instance killed with the claim in hand: another process resolves the row when the lease ends"              |
|                                                                   | `test/integration/outbox/publisher.test.ts`     | "I-6.2: events written while no publisher runs are published when one starts"                                        |
|                                                                   | `test/integration/outbox/publisher.test.ts`     | "I-4.2: events claimed by a publisher that then died are published by the running one when the lease ends"           |
|                                                                   | `test/integration/worker/worker.test.ts`        | "at start the rows near or past their deadline get the grace"                                                        |

## Concurrency tests (§13, the eight scenarios), with real processes

| Scenario                                                   | File                                             | Test                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 1. The same bet 50 times in parallel: one debit            | `test/concurrency/c1-same-bet.spec.ts`           | "C-1 same BET 50 times in parallel debits once"                                             |
|                                                            | `test/concurrency/c1-same-bet.spec.ts`           | "C-1 via SQS: 50 messages with the same messageId produce one effect"                       |
|                                                            | `test/concurrency/c1-same-bet.spec.ts`           | "C-1 mixed: the same key over HTTP and over SQS at once produces one effect"                |
| 2. The mandatory scenario of §8: 100.00, two bets of 80.00 | `test/concurrency/c2-balance-race.spec.ts`       | "C-2 two BET 80.00 on 100.00 BRL: one PROCESSED, one REJECTED, 20.00"                       |
|                                                            | `test/concurrency/c2-balance-race.spec.ts`       | "C-2 equal values: 150 BET of 1.00 on 100.00 give 100 PROCESSED, 50 REJECTED, balance 0.00" |
| 3. Distinct wallets in parallel, and no global lock        | `test/concurrency/c3-distinct-wallets.spec.ts`   | "C-3 20 wallets x 10 operations in parallel end with exact balances"                        |
|                                                            | `test/concurrency/c3-distinct-wallets.spec.ts`   | "C-3 no global lock: a held wallet does not block another"                                  |
| 4. Three instances at once                                 | `test/concurrency/c4-multi-instance.spec.ts`     | "C-4 three instances share the work"                                                        |
| 5. A consumer killed after the commit and before the ack   | `test/concurrency/c5-crash-after-commit.spec.ts` | "C-5 worker killed after commit and before ack: one effect, no loss"                        |
| 6. Two publishers on one outbox                            | `test/concurrency/c6-two-publishers.spec.ts`     | "C-6 two publishers on one outbox lose nothing and keep per-wallet order"                   |
|                                                            | `test/concurrency/c6-two-publishers.spec.ts`     | "C-6 nothing is published before the financial commit"                                      |
| 7. A reversal delivered before its reference               | `test/concurrency/c7-reference-first.spec.ts`    | "C-7 REFUND before its BET resolves by itself within seconds"                               |
|                                                            | `test/concurrency/c7-reference-first.spec.ts`    | "C-7 chain delivered backwards resolves link by link"                                       |
|                                                            | `test/concurrency/c7-reference-first.spec.ts`    | "C-7 REFUND and ROLLBACK of the same BET in parallel: exactly one PROCESSED"                |
| 8. A restart with final consistency                        | `test/concurrency/c8-restart.spec.ts`            | "C-8 restart under load ends consistent"                                                    |

Every wallet a spec opens is checked when the spec ends (`test/support/preload.ts`): the balance is the sum of its ledger, the versions have no gap and no repeat, and every entry has its transaction.

## The eliminatory failures (§14)

| Failure                                          | File                                             | Test                                                                                          |
| ------------------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `number` for money                               | `src/shared/domain/money.test.ts`                | "no path of Money goes through number"                                                        |
|                                                  | `test/meta/source-scans.test.ts`                 | "no file of money goes through a float"                                                       |
| A negative balance caused by a race              | `test/concurrency/c2-balance-race.spec.ts`       | "C-2 two BET 80.00 on 100.00 BRL: one PROCESSED, one REJECTED, 20.00"                         |
|                                                  | `test/integration/schema/transactions.test.ts`   | "wallet: a balance "                                                                          |
| A duplicated debit or credit                     | `test/concurrency/c1-same-bet.spec.ts`           | "C-1 same BET 50 times in parallel debits once"                                               |
|                                                  | `test/concurrency/c5-crash-after-commit.spec.ts` | "C-5 worker killed after commit and before ack: one effect, no loss"                          |
|                                                  | `test/integration/a5-bug-cases.test.ts`          | "A-5.9 a reversal that the rule let through and the single-reversal index refused"            |
| Idempotency only in memory                       | `test/concurrency/c8-restart.spec.ts`            | "C-8 restart under load ends consistent"                                                      |
|                                                  | `test/integration/app/lock-order.test.ts`        | "a replay through the shortcut issues no lock, no insert and no update: one read"             |
| Correct with one instance only                   | `test/concurrency/c4-multi-instance.spec.ts`     | "C-4 three instances share the work"                                                          |
|                                                  | `test/integration/app/lock-order.test.ts`        | "two first-time requests for one wallet, from two instances, never deadlock (20 repetitions)" |
| An event published before the commit             | `test/concurrency/c6-two-publishers.spec.ts`     | "C-6 nothing is published before the financial commit"                                        |
|                                                  | `test/integration/outbox/claim.test.ts`          | "the claim never takes an event of a transaction that has not committed"                      |
| No auditable ledger                              | `test/integration/schema/ledger.test.ts`         | "ledger: an entry cannot be updated, deleted or truncated, not even by the owner"             |
|                                                  | `test/integration/http/reconcile.test.ts`        | "a wallet with its opening, bets and a refund adds up"                                        |
| Tests that replace PostgreSQL and SQS with mocks | `test/meta/no-mocks.test.ts`                     | "integration, concurrency and chaos tests never mock pg or the SQS client"                    |

## The API (§9) and observability (§12)

| Requirement                                           | File                                            | Test                                                                                             |
| ----------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Creating a wallet                                     | `test/integration/http/write-endpoints.test.ts` | "POST /wallets creates the wallet of the README"                                                 |
| Submitting a transaction: every status and its replay | `test/integration/http/status-table.test.ts`    | "a BET the wallet cannot pay"                                                                    |
|                                                       | `test/integration/http/write-endpoints.test.ts` | "a BET of the README: 201, PROCESSED, 975.00, and the replay of it is 200 with idempotentReplay" |
|                                                       | `test/integration/http/write-endpoints.test.ts` | "the same key with another payload is 409 IDEMPOTENCY_CONFLICT in problem+json, retryable false" |
| Queries: wallet, ledger, transaction                  | `test/integration/http/queries.test.ts`         | "the ledger is paged by cursor, newest first, with no duplicate and no gap over 120 entries"     |
|                                                       | `test/integration/http/queries.test.ts`         | "a transaction is read by its id and by the provider and the external id"                        |
| Reconciliation                                        | `test/integration/http/reconcile.test.ts`       | "thirty reconciliations while two hundred BETs run on one wallet never see a divergence"         |
|                                                       | `test/integration/http/reconcile.test.ts`       | "reconciling changes nothing: no row, no version, no event, no timestamp moves"                  |
| Health checks                                         | `test/integration/app/boot.test.ts`             | "it boots with Postgres unreachable and stays alive: live 200, ready 503 with postgres down"     |
|                                                       | `test/integration/consumer/readiness.test.ts`   | "with the queue cut it says down within 1500 ms and ready is 503 while live stays 200"           |
| Metrics                                               | `test/integration/http/metrics-health.test.ts`  | "every metric of the contract is exposed at boot, and reads as a real zero"                      |
| Logs with no financial payload                        | `test/integration/http/metrics-health.test.ts`  | "the log contract: every line is JSON, no key and no amount of a financial payload is in it"     |
| The catalog of errors                                 | `test/integration/http/catalog-table.test.ts`   | "every code of the catalog has a row"                                                            |

## Beyond the list: outages, the pool, shutdown

| What                                                                  | File                                                   | Test                                                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL gone: 503 with `Retry-After`, nothing lost, back by itself | `test/chaos/x1-pg-drop.spec.ts`                        | "X-1 PG dropped: 503 with Retry-After, breaker opens, zero DLQ, exact recovery"                                          |
| PostgreSQL frozen: bounded answers                                    | `test/chaos/x2-pg-freeze.spec.ts`                      | "X-2 PG frozen (blackhole): 503 within the statement timeout, breaker opens, no DLQ"                                     |
| SQS cut: HTTP goes on, the outbox waits                               | `test/chaos/x3-sqs-cut.spec.ts`                        | "X-3 SQS cut: every bet is PROCESSED, the outbox backlog and its lag grow"                                               |
| A slow broker holds no database connection                            | `test/integration/outbox/hung-sqs.test.ts`             | "with SQS hung, 30 BETs are 201 and fast, no connection stays idle in transaction"                                       |
| A request to the queue that never answers ends                        | `src/modules/messaging/application/sqs-client.test.ts` | "the readiness probe gives up within its second"                                                                         |
|                                                                       | `test/integration/outbox/publisher.test.ts`            | "a call to the queue that never answers does not hold the publisher"                                                     |
| A queue that takes nothing is waited out, whatever the backlog        | `test/integration/outbox/publisher.test.ts`            | "with the events queue out and a backlog larger than a claim, a publisher does not go through the backlog at full speed" |
| A call to the queue carries several wallets and never splits one      | `test/integration/outbox/publisher.test.ts`            | "a claim over many wallets goes in calls of ten entries"                                                                 |
| A claim reads a bounded part of each wallet                           | `test/integration/outbox/claim.test.ts`                | "the claim reads of each wallet only what it may take"                                                                   |
| The plan of a claim does not follow the statistics                    | `test/integration/outbox/claim.test.ts`                | "the plan of a claim does not follow the statistics"                                                                     |
| The publisher does not wait for the pool of the requests              | `test/chaos/x5-pool.spec.ts`                           | "X-5 the publisher does not wait for the pool of the requests"                                                           |
| The gauges of the outbox do not read the backlog                      | `test/integration/outbox/gauges.test.ts`               | "the gauges say how many events are pending and how old the oldest is, and the age is read from one row"                 |
| An idle connection is kept as long as the configuration says          | `test/integration/app/boot.test.ts`                    | "an idle connection is kept for as long as the configuration says"                                                       |
| What a claim reads does not grow with the backlog                     | `test/integration/outbox/claim.test.ts`                | "what a claim reads does not grow with the backlog: 20 000 pending events of 50 wallets"                                 |
|                                                                       | `test/integration/outbox/claim.test.ts`                | "what a claim reads does not grow with the backlog: every head waiting for its next attempt"                             |
|                                                                       | `test/integration/outbox/claim.test.ts`                | "what a claim reads does not grow with the backlog: most heads leased by other publishers"                               |
| The bound on a claim leaves no wallet behind                          | `test/integration/outbox/claim.test.ts`                | "with more wallets waiting than a claim looks at, the oldest events still go first"                                      |
| Both out, in three orders of return                                   | `test/chaos/x4-both-down.spec.ts`                      | "X-4 both out, back "                                                                                                    |
| The pool: dead backends, an exhausted pool, a dead idle client        | `test/chaos/x5-pool.spec.ts`                           | "X-5 killed backends do not leak pool slots"                                                                             |
|                                                                       | `test/chaos/x5-pool.spec.ts`                           | "X-5 an exhausted pool is a 503 and never a hang"                                                                        |
|                                                                       | `test/integration/app/pool-idle.test.ts`               | "a pooled client that dies while idle does not take the process down"                                                    |
| Graceful shutdown                                                     | `test/chaos/x6-shutdown.spec.ts`                       | "X-6 SIGTERM with messages in flight exits 0 within the grace and loses nothing"                                         |
|                                                                       | `test/chaos/x6-shutdown.spec.ts`                       | "X-6 SIGTERM with a stuck handler exits 1 before the grace runs out"                                                     |
| A deadline that passed during an outage                               | `test/chaos/x7-ttl-after-outage.spec.ts`               | "X-7 a pending REFUND whose BET waited out an outage in the queue is PROCESSED, not REJECTED"                            |
| The emulator still behaves as the tests assume                        | `test/chaos/x8-emulator-sentinel.spec.ts`              | "emulator semantics match the pinned image: a group with messages in flight is blocked"                                  |
| The lock order, statement by statement                                | `test/integration/app/lock-order.test.ts`              | "the wallet is locked FOR NO KEY UPDATE before the first INSERT"                                                         |
| The deadlock the lock order avoids, reproduced                        | `test/integration/schema/lock-order.test.ts`           | "inserting a referencing row first and then taking FOR UPDATE deadlocks"                                                 |
| Ten bug cases, A-5.1 to A-5.10                                        | `test/integration/a5-bug-cases.test.ts`                | "every case from A-5.1 to A-5.10 has a test in this file"                                                                |
| No test passes without having looked                                  | `test/meta/early-returns.test.ts`                      | "no spec of integration, concurrency or chaos returns early from behind a guard"                                         |
| Nothing is skipped                                                    | `test/meta/no-skips.test.ts`                           | "the repository is set up for it: every capability is on, and test:all runs the check"                                   |

## Load (§14, optional)

`bun run test:load` runs the phases against three processes of the service and compares the database with what the client was told; the report of the last full run is `docs/LOAD-TEST.md`. The tool has tests of its own under `test/load/`, among them a run against a stub that corrupts one result on purpose and must be reported as invalid.

## What is not tested

- Mutation testing of the application: there is no catalog of mutants for `src/`, and the catalog of the test tools (`test/mutation/support.json`) was not run to the end. `bun run test:mutation` says so.
- Authentication: there is nothing to test but the guard that lets everything through (`test/integration/auth/noop.test.ts`).
- The real AWS SQS: every queue test runs against the emulator, pinned by digest.
