# 0006. A transaction is reversed at most once, by a REFUND or a ROLLBACK, and a REFUND after a WIN is accepted

**Status:** accepted

## Context

A `REFUND` reverses a `BET`; a `ROLLBACK` reverses a `BET`, a `WIN` or a `REFUND`. The statement of the challenge says a reversal must not be applied twice, but it can be read two ways: at most one reversal of each _kind_ per transaction, or at most one reversal of _any_ kind. The literal reading lets `BET`, then `REFUND`, then `ROLLBACK` of the same `BET` credit the player twice.

A second gap: `BET 10`, `WIN 20`, then `REFUND` of the `BET` gives the stake back and keeps the prize. The statement does not say whether to refuse it.

## Decision

- **One processed reversal per referenced transaction, of any kind.** The rule is in the pure decision (`ALREADY_REVERSED`), in the partial unique index `uq_tx_single_reversal` on the reference of a processed `REFUND` or `ROLLBACK`, and in the check that a processed reversal always has a resolved reference (without it a `NULL` would slip past the index). Because the reference is always in the same wallet, the lock of ADR 0004 already serialises the reversals; the index fires only on a bug. If it does (`23505` on that index at the final update), the whole operation runs once more and answers `ALREADY_REVERSED`, with a warning in the log and a counter.
- A rejected reversal does not take the place: only a processed one counts. A `ROLLBACK` of a `REFUND` is legal, because it references another transaction.
- **A `REFUND` after a `WIN` is accepted** and documented. Refusing it would break the flow in which a provider cancels a round with a `REFUND` of the `BET` and a `ROLLBACK` of the `WIN`.
- A reversal must have the amount of the transaction it references (`AMOUNT_MISMATCH`), the same provider, player, wallet, currency and round (`REFERENCE_MISMATCH`), and enough balance to be applied (`REVERSAL_WOULD_OVERDRAW`, a different code from `INSUFFICIENT_FUNDS`).

## Consequences

A player can never be credited twice for one transaction, which the rubric treats as disqualifying; the price is that after `BET`, `REFUND`, `ROLLBACK` of the `REFUND`, a new `REFUND` of the `BET` stays refused. The literal reading was rejected because its failure is silent money and its benefit is a corner nobody asked for; the interpretation is part of the documented ones in the README. If the reviewers read the rule the other way, the change is the index and one line of the decision, and the tests that name the rule say where.
