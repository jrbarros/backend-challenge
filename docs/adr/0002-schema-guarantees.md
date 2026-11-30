# 0002. The guarantees live in the schema, one object per guarantee

**Status:** accepted

## Context

The challenge says the uniqueness, immutability and non-negativity of the money must hold in the database and not only in the code (section 5.9), and the rubric treats a missing ledger audit trail, a double debit and a negative balance as disqualifying. Keeping these rules in the application does not meet that, and keeping them in the database can still leave a hole: an index on the reference of a reversal that a NULL slips past, a trigger that sums the whole ledger on every write, tests that switch triggers off with `session_replication_role`, tables that `TRUNCATE` could empty.

## Decision

Migrations are hand-written SQL in pairs (`up` and `down`), applied by a runner under an advisory lock, one transaction per file. Each guarantee has one named object, and a test in raw SQL for each:

| Guarantee                                                                              | Object                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No negative or NaN balance, in the wallet, the ledger and the balance a replay returns | CHECKs `ck_wallet_balance`, `ck_ledger_balances`, `ck_tx_result_balance` (every bound on a `numeric` also refuses NaN, because `numeric` accepts it and NaN compares greater than every number) |
| No money past the column                                                               | `numeric(20,2)`: a larger value is `22003` in the database and `BALANCE_LIMIT_EXCEEDED` in the service                                                                                          |
| One request per key, per provider                                                      | `uq_tx_provider_key`, `uq_tx_provider_external` (never a global key)                                                                                                                            |
| One reversal per reference, of any kind                                                | partial unique index `uq_tx_single_reversal` plus the CHECK `ck_tx_reference_resolved` that closes the NULL hole                                                                                |
| The ledger is never changed                                                            | trigger `wallet_ledger_entries_append_only` (UPDATE, DELETE, TRUNCATE, from the owner too) and no such privilege for the runtime role                                                           |
| A terminal transaction never changes, what identifies a transaction never changes      | trigger `wager_transactions_guard`, plus append-only protection against DELETE and TRUNCATE                                                                                                     |
| An entry is the movement of its transaction                                            | composite foreign keys: the wallet and currency of the wallet, the wallet, currency and amount of the transaction                                                                               |
| The balance is what the ledger says                                                    | deferred constraint triggers: at COMMIT the wallet equals the last entry (two index lookups, never a sum)                                                                                       |
| An unpublished event is never lost                                                     | trigger `outbox_guard` refuses deleting or truncating it and changing what it says                                                                                                              |
| The application cannot do what only the owner may                                      | runtime role `wagering_app` without DDL, TRUNCATE, TRIGGER or any write on the ledger beyond INSERT                                                                                             |
| Rolling back cannot lose money                                                         | each `down` refuses while it would drop wallets, transactions, ledger entries or unpublished events                                                                                             |

Details that were decided on the way: `wallets.version` and `wallet_ledger_entries.wallet_version` are `integer` (the driver reads `bigint` as a string and 2.1 billion balance changes on one wallet is beyond any real wallet); the transaction's `currency` is the currency of the request and has no foreign key to the wallet, so a `CURRENCY_MISMATCH` can be stored and replayed, while the ledger does have one; a plain `TRUNCATE` of a referenced table is refused by PostgreSQL itself before any trigger, and the triggers stop the `CASCADE` form.

## Consequences

- A bug in the service, or a person with the application's credentials, cannot corrupt the ledger; only the owner can change the schema, and even the owner is stopped by the triggers unless one is dropped on purpose (a visible act that the catalog fingerprint test would show).
- Every write must be consistent at COMMIT, so the service writes the wallet and the entry together under the wallet lock; the order of the statements inside the transaction does not matter.
- The catalog fingerprint (columns, constraints, indexes, triggers, functions, privileges) is the test that `up`, `down` and `up` is one schema.
- Rejected: a trigger that recomputes the balance with `SUM` (O(history), and it would lock the wallet), `session_replication_role = replica` in tests (needs a superuser and hides defects), a global idempotency key (a false conflict between providers), letting the application own the schema.
