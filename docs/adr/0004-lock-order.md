# 0004. One lock order for every financial operation: the wallet first, with FOR NO KEY UPDATE

**Status:** accepted

## Context

Every operation that moves money is serialised by the wallet it touches: two bets on one wallet must not both read the same balance. The schema also has foreign keys from the transaction and the ledger tables to the wallet, and PostgreSQL takes `FOR KEY SHARE` on the referenced wallet row for every insert of a row that points to it. A `SELECT ... FOR UPDATE` on the wallet conflicts with that share lock, so two transactions of the same wallet that each insert first and lock afterwards wait for each other: a deadlock (`40P01`) that the database resolves by killing one of them. A retry of the victim hides this trap without removing it.

## Decision

Every operation takes its locks in the same order, and nothing that refers to the wallet is written before the wallet is locked:

1. HTTP only: look the request up without a lock. A replay or a conflict is answered here and never waits for a wallet.
2. Admission by wallet, in memory. An optimisation that keeps one stuck wallet from taking the process; never the guarantee.
3. `BEGIN`, and one statement that sets `lock_timeout`, `statement_timeout` and `idle_in_transaction_session_timeout` for this transaction alone.
4. The wallet row, `FOR NO KEY UPDATE`. Weaker than `FOR UPDATE` and compatible with `FOR KEY SHARE`, so even an insert that came first could not deadlock with it (defence in depth). The ORM's lock modes do not emit it, so it is explicit SQL.
5. The claim of the request: `INSERT ... ON CONFLICT DO NOTHING` with no conflict target, so both idempotency uniques are covered. No row inserted means someone else has the request: read it again under the lock and classify it (ADR 0005).
6. The decision, a pure function of the wallet, the request and the reference.
7. The writes: the transaction row, the ledger entry, the wallet with its expected version, the outbox events.
8. `COMMIT`, and only then the answer.

A lock that does not come in time is a 503 with `Retry-After`; a deadlock victim runs again, up to three times, in a new transaction. Tests prove the order from outside: the statements the service issues are read from the driver and `lock` comes before the first `INSERT`; two instances on one wallet never deadlock; a winner held open without a commit makes its duplicate wait and then answer as its replay, and if the winner rolls back the duplicate wins. A scan of the sources fails the build on a plain `FOR UPDATE`.

## Consequences

All writers of one wallet are serialised for the length of their transaction, which bounds the throughput of a hot wallet; the load test measures it and reports the waits and the 503s. Replays and conflicts never wait, so a wallet held by another connection still answers them.

Rejected:

- Optimistic concurrency with retry on a version conflict. Under duplicates or a hot wallet it turns contention into a storm of retries; the version stays as a check on the write, not as the protocol.
- A single atomic `UPDATE wallets SET balance = balance - x WHERE balance >= x`. The ledger needs `balance_before` and `balance_after`, the idempotency claim needs the same exclusion, and reversals read the transaction they reverse before they write.
- An advisory lock per wallet. A hashed key collides between wallets, and the row lock is needed for the update anyway.
- The claim before the lock, which answers duplicates without waiting. Kept in reserve only: it is the alternative to apply if the burst of duplicates in the load test fails with the order above.
