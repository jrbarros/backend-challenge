# 0005. Idempotency is per provider, by key and by external id, over a hash of the business request

**Status:** accepted

## Context

Providers retry. A request that arrives twice, over HTTP or from the queue, must change the balance once, and a request that reuses an identifier for something else must be refused rather than answered with the result of the other one. A key that is global across providers produces conflicts between providers that have nothing to do with each other, and a hash of the whole message of the queue calls the same request a conflict when it comes over the other door.

## Decision

- **Identity.** `UNIQUE(provider_id, idempotency_key)` and `UNIQUE(provider_id, external_transaction_id)`, and every lookup carries the provider.
- **Hash.** `v1:` followed by the SHA-256 of the canonical JSON (RFC 8785) of nine fields picked one by one: provider, external id, player, wallet, round, game, kind, money, and the reference when there is one. A reference that is absent is left out; `null` is refused at the edge. The key, the message id, the correlation id and every timestamp are not part of the request. One function serves HTTP and the queue, so the same request has one hash through either door.
- **Classification**, a pure function over what the database holds under the key and under the external id: nothing is a new request; both in one row is a replay if the hashes are equal and a conflict otherwise; each in a different row is `IDEMPOTENCY_CONFLICT`; only the key is a replay or `IDEMPOTENCY_CONFLICT` by the hash; only the external id, under another key, is `EXTERNAL_TRANSACTION_CONFLICT` even when the hash is equal.
- **Replay** answers with what was stored: the status, the failure code and the balance the request saw when it ended, in the currency of the wallet, with `idempotentReplay: true`. A processed request is 201 the first time and 200 after; a rejection is 422 every time; a request waiting for its reference is 202 every time; a stored `FAILED` is the same 500.
- **A rejection is a result, not an exception.** The decision returns `REJECTED` inside the transaction, which commits it, and the 422 is sent after the commit. Throwing inside would roll the rejection back, and the retry would be evaluated again against a different balance.
- A wallet that does not exist is a 422 that stores nothing and reserves no key.

## Consequences

Two requests can be told apart whatever door they came through, and a provider can retry for as long as it likes. The cost is one hash per request and two lookups (both identities are read together, under the lock, and again after an `ON CONFLICT` that inserted nothing). Rejected: a key alone (it ignores the payload, so a reused key with another amount would be answered with the old result), a global key, an in-memory or cache-based deduplication (it would not survive a restart or span instances), and answering a replay with 409 (a provider cannot tell a safe retry from an error).
