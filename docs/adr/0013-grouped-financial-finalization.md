# 0013. Group the independent writes of a balance-changing finalization

**Status:** accepted

## Context

After record 0012, a new HTTP BET still made eleven driver calls: shortcut, BEGIN, local timeouts, wallet lock, claim, five final writes and COMMIT. The financial path already uses explicit SQL. In a controlled eight-variant study, grouping the final writes while retaining MikroORM and Knex improved isolated HTTP throughput by about 21%; removing ORM layers did not give a uniform gain. The study used two short runs per variant and does not establish integrated capacity.

## Decision

For APPLY, send the transaction's terminal state, ledger entry, expected-version wallet update, two outbox events and dependent wake-up as five data-modifying CTEs in one parameterized SQL call. A new HTTP BET now makes seven driver calls. The same finalizer handles pending-worker resolutions. REJECT and NO_BALANCE_EFFECT retain their existing sequential path.

Repositories prepare `SqlWrite` values and keep their SQL and affected-row contracts in one place. Their standalone methods execute the same values. `executeIndependentWrites` composes the statements and checks every returned count inside the existing transaction: one terminal row, one ledger entry, one wallet update and exactly two events. A missing effect is an invariant failure, never a successful partial operation. The wake-up may touch any nonnegative number of rows.

The wallet lock and idempotency claim still happen before finalization, with the same lock order, pool, ORM scope, timeouts and retries. The claim establishes the immediate foreign-key target. Wallet/ledger consistency is still checked by the deferred constraint triggers at COMMIT. No transaction is held open around a queue send.

Sibling data-modifying CTEs share a snapshot and have no guaranteed execution order. The helper is only for writes to disjoint rows that do not depend on reading sibling changes through a base table. The wake-up explicitly excludes the row being finalized, including when the worker started with it in PENDING_REFERENCE. Its other rows are scoped to the same provider, wallet and reference. The wake-up changes scheduling only; workers resolve those rows after commit under the wallet lock.

Reference: [PostgreSQL data-modifying WITH](https://www.postgresql.org/docs/current/queries-with.html#QUERIES-WITH-MODIFYING).

## Consequences

The 21% above is the prototype's. The implementation that was merged was compared with `de3a6a4` on the same isolated bench, two runs of each: with windows of 30 s the median went from 1 546 to 1 682 requests a second (+8.8%; 1 429 and 1 662 before, 1 680 and 1 684 after), and with windows of 10 s from 1 516 to 1 645, where one run of the new code (1 458) was below both runs of the old (1 497 and 1 534). Four runs of each do not fix the size of the gain; what they confirm is the seven calls.

The finalization saves four driver calls and the associated query preparation and communication. It keeps the same number of business effects and durability settings. It does not independently establish a network bottleneck, remove wallet serialization, or prove sustainable throughput with the publisher and consumer active.

Regression coverage measures the seven calls through the real driver, checks concurrent duplicate/reversal behavior and pending chains, injects real SQL errors, and uses triggers that silently suppress each required effect. Suppressing only one of the two outbox events must also roll back the whole operation. The existing inconsistent-wallet test still reaches the deferred schema check at COMMIT.

Rejected: shipping the diagnostic monkey patch that buffered repository calls with fabricated row counts; duplicating the repositories' SQL in an unrelated finalizer; bypassing MikroORM or adding a separate pg pool; grouping the lock or claim with writes that depend on their outcome; and removing the external EntityManager fork in the same change, whose isolated gain was inconclusive.
