# Architecture decision records

One record per decision that would be expensive to rediscover: what forced it, what was decided, what it costs, and what was rejected and why. They are written when the code that carries the decision is written, and a decision that is replaced gets a new record instead of an edit.

| Record | Decision | Status |
|---|---|---|
| [0001](0001-mikroorm-v6.md) | MikroORM v6 owns the pool and the transaction scope; the money path is explicit SQL | accepted |
| [0002](0002-schema-guarantees.md) | The guarantees live in the schema, one object per guarantee | accepted |
| [0003](0003-money-bigint-cents.md) | Money is a bigint of cents; the database column is `numeric(20,2)` read as a string | accepted |
| [0004](0004-lock-order.md) | One lock order for every financial operation: the wallet first, with `FOR NO KEY UPDATE` | accepted |
| [0005](0005-idempotency.md) | Idempotency is per provider, by key and by external id, over a hash of the business request | accepted |
| [0006](0006-reversals.md) | A transaction is reversed at most once, by a `REFUND` or a `ROLLBACK`, and a `REFUND` after a `WIN` is accepted | accepted |
| [0007](0007-consumer-and-breaker.md) | The consumer sorts failures by what they say, counts in the database, and stops when the database is out | accepted |
| [0008](0008-outbox-lease.md) | The outbox is published by leases, never by a transaction held open around a send | accepted |
| [0009](0009-pending-references.md) | A transaction that arrives before its reference waits, is woken by rescheduling and is resolved by a scheduled worker | accepted |
| [0010](0010-auth-port.md) | Authentication is a port and a guard that refuses nobody; no identity provider is built | accepted |
| [0011](0011-outbox-calls-carry-several-wallets.md) | What the load test changed in the outbox: a time limit that is enforced, a claim whose plan is fixed and whose cost is bounded, calls that carry several wallets, a pause when nothing is taken, connections of its own | accepted |
| [0012](0012-batched-writes-and-database-admission.md) | Events and publisher acknowledgements use grouped SQL writes; the main database pool has bounded admission | accepted |
| [0013](0013-grouped-financial-finalization.md) | Balance-changing finalization groups five independent writes after the lock and claim, with affected-row checks | accepted |

The design the records come from is `docs/DESIGN.md` (in Portuguese, written before the code), and `docs/ARCHITECTURE.md` is the summary of what was built, with the code and the test of each decision.
