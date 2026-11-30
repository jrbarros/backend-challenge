# Use Case and HTTP Implementation Plan (plan 4 of 8)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The NestJS application boots, creates wallets, processes wager transactions over HTTP with the lock order, idempotency and reversal rules of the design, answers the query, reconciliation, health and metrics endpoints, and passes the capabilities `submit`, `queries`, `reconcile`, `health` and `metrics`: specs C-1 (HTTP variant), C-2, C-3, the HTTP parts of C-7, I-2, I-7, A-3 (app half) and A-4.

**Architecture:** One use case, `ProcessWagerTransaction`, runs the single lock order of DESIGN 6.3: replay shortcut without a lock (HTTP only), per-wallet admission in memory, `BEGIN` with `set_config` timeouts, `SELECT ... FOR NO KEY UPDATE` on the wallet, claim by `INSERT ... ON CONFLICT DO NOTHING`, the pure `settleWager` decision, writes, `COMMIT`, response. MikroORM v6 owns the pool and the transaction scope; the money path runs explicit SQL through the transaction's own knex handle (plan 2, Task 1). Controllers are thin: zod at the edge, the use case, a result mapper, one problem+json error filter driven by a catalog.

**Tech Stack:** Bun, NestJS 12 (Express adapter), MikroORM 6 (`@mikro-orm/postgresql`), zod 4, pino, prom-client, `pg`.

**Spec:** `docs/DESIGN.md` v1.1 sections 5, 6.2 to 6.6, 6.9 (HTTP side), 6.10, 6.11, 6.12, 7, 14; `docs/TEST-DESIGN.md` sections 3, 5 (I-2, I-7), 6 (C-1 to C-3), 8 (A-3, A-4); `README.md` sections 8, 9, 12.

**Out of scope:** the inbox step and the SQS consumer (plan 5); the outbox publisher (plan 6); waking dependents and the pending worker (plan 7); the SQS readiness checks and the circuit-breaker gauge value (plans 5 and 6); pool X-5 specs and docs (plan 8).

**Plan roadmap:** 1 test foundation (done); 2 schema (done); 3 domain (done); 4 this plan; 5 SQS consumer; 6 outbox and publisher; 7 pending-reference worker; 8 closing.

## Global Constraints

- Lock order on every financial transaction, in this order and no other (DESIGN 6.3): replay shortcut without a lock (HTTP only); admission by wallet (1 in flight, queue 200, wait 5 s, then 503 `WALLET_BUSY`); `BEGIN` then one `set_config` call for `lock_timeout` (2000 ms), `statement_timeout` (5000 ms) and `idle_in_transaction_session_timeout`; `SELECT ... FROM wallets WHERE id = ? FOR NO KEY UPDATE`; claim `INSERT INTO wager_transactions ... ON CONFLICT DO NOTHING RETURNING id` with **no conflict target** and status `PENDING`; decision; writes; `COMMIT`; only then respond. No `FOR UPDATE` anywhere in `src/` without `SKIP LOCKED`.
- Zero rows from the claim: re-read by `(provider_id, idempotency_key)` and by `(provider_id, external_transaction_id)`, classify with `classifyIdempotency`, return the replay or the 409. No retry of `23505` for the two idempotency uniques.
- `55P03` (lock timeout) is `503 LOCK_TIMEOUT` with `Retry-After: 1`, never retried inside the request. `40P01` and `40001` re-run the whole transaction, new transaction, at most 3 attempts. Unknown errors are `500 INTERNAL_ERROR`, `retryable: false`, without SQL text in the body.
- A rejection is a committed result, not an exception: the `REJECTED` row (and its event) is written, then the answer is 422. Replay repeats the stored status: `PROCESSED` 201 becomes 200, `REJECTED` 422 stays 422, `PENDING_REFERENCE` 202 stays 202, `FAILED` 500.
- Status map: payload or header invalid 400; idempotency conflict 409 (`IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`); duplicate wallet 409 `WALLET_ALREADY_EXISTS`; `WALLET_NOT_FOUND` is 422 on submission (nothing persisted, the key is not reserved) and 404 on GET, same `errorCode`; transient 503 + `Retry-After: 1` (`LOCK_TIMEOUT`, `DEPENDENCY_UNAVAILABLE`, `TRANSIENT_DB_ERROR`, `WALLET_BUSY`); errors are `application/problem+json` with `errorCode`, `correlationId`, `retryable`.
- `FAILED` is persisted only for a known invariant violation (`23514`, `P0001`, `23503`, `23001`, a `23505` that is none of the three known uniques, `affectedRows != 1`): the financial transaction rolls back, a `FAILED` row is written in a **new** transaction, the answer is 500 `INTERNAL_INVARIANT_VIOLATION`, replay repeats it. A transient error is never persisted as `FAILED`.
- Edge: text fields reject control characters (`\P{Cc}`), ids are lowercase UUIDs also in path and header, the body is a strict object (unknown field is 400), `kind` `OPENING` is `INVALID_KIND`, money must satisfy `Money.from`. A NUL byte anywhere is 400, never 503.
- Logs are JSON through pino with only `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`, plus `event`, `errorCode`, `durationMs`; never amounts, balances, payloads, `playerId` or the driver `detail`.
- Contract constants of the tests (`test/concurrency/_setup.ts`): entry `src/main.ts`, env names and defaults of TEST-DESIGN section 3, `/health/live` answers `{"status":"ok","instanceId","pid"}`, `/health/ready` and `/metrics` as there, every contract metric is exposed from boot (a metric not exposed is an error to `ApiClient.metric`).
- `OPENING` is internal: it never enters through the API; opening a wallet with a balance above zero writes the wallet (version 1), a `PROCESSED` `OPENING` transaction, the `CREDIT` entry at version 1 and one `WalletBalanceChanged` event, all in one transaction (ruling: no `WagerTransactionProcessed` for `OPENING`, it is not a provider transaction).
- Parameters in SQL use `?` placeholders and bind through knex; a `?` must never appear inside a string literal or a jsonb operator.
- In-process tests that need the database use `needs('schema')`; black-box specs through the cluster use the capability they prove. A role the app does not implement yet (`consumer`, `publisher`, `worker`) is accepted by the config and ignored by the module map, so the default `APP_ROLES` of the cluster boots; each later plan fills its entry.

## Review Focus

- A replay answers while another connection holds the wallet lock, and a payload that differs answers 409 the same way (Task 5, test "replay and conflict do not wait for the wallet lock").
- A duplicate sent while the winner is still open waits and becomes a replay; if the winner rolls back, the duplicate becomes the winner (Task 5, tests "winner left open" and "winner rolled back").
- A `REJECTED` result is replayed as 422 with the same `failureCode` (Task 11, status table).
- NUL, a control character, an uppercase UUID, an unknown field and a missing header at every entry point are 400 (Task 11, edge table).
- Postgres down at boot or later: the process stays alive, `live` is 200, `ready` and every write are 503 with `Retry-After`, never 500 (Task 7, test "boots with Postgres unreachable").

## File Structure

```
src/main.ts
src/bootstrap/create-app.ts  app.module.ts  shutdown.ts
src/config/config.ts
src/shared/logger.ts  errors.ts  cursor.ts  http/problem.filter.ts  http/edge.ts
src/database/database.ts  db-error.ts  entities.ts  database.module.ts
src/modules/wallet/application/create-wallet.ts  wallet-queries.ts  reconcile-wallet.ts
src/modules/wallet/infrastructure/wallet.repository.ts  ledger.repository.ts
src/modules/wallet/http/wallet.controller.ts  wallet.schemas.ts
src/modules/wagering/application/process-wager-transaction.ts  wallet-admission.ts
src/modules/wagering/infrastructure/transaction.repository.ts
src/modules/wagering/http/wagering.controller.ts  wagering.schemas.ts
src/modules/messaging/infrastructure/outbox.repository.ts
src/modules/observability/metrics.ts  health.registry.ts  health.controller.ts  metrics.controller.ts
test/support/app-db.ts
test/integration/app/*.test.ts      test/integration/http/*.test.ts
docs/adr/0004-lock-order.md  0005-idempotency.md  0006-reversals.md
```

---

### Task 1: Configuration and logging

**Files:**

- Create: `src/config/config.ts`, `src/shared/logger.ts`
- Test: `src/config/config.test.ts`, `src/shared/logger.test.ts`

**Interfaces:**

- `type Role = 'http' | 'consumer' | 'publisher' | 'worker'`; `loadConfig(env: Record<string, string | undefined>): Config`, throws `ConfigError` (message names the variable, never prints a URL's password).
- `interface Config { nodeEnv: 'development' | 'test' | 'production'; roles: ReadonlySet<Role>; port: number; instanceId: string; databaseUrl: string; aws: { endpoint?: string; region: string }; sqs: { commandQueueUrl?: string; dlqUrl?: string; eventsQueueUrl?: string }; faultInjection?: FaultPoint; logLevel: string; timings: Timings }`; `Timings` has one numeric field per variable of the TEST-DESIGN section 3 list with its production default (`pendingTtlMs`, `pendingBackoffBaseMs`, `pendingBackoffCapMs`, `pendingPollMs`, `recoveryGraceMs`, `outboxLeaseMs`, `outboxPollMs`, `sqsVisibilityTimeoutS`, `sqsLongPollS`, `handlerTimeoutMs`, `breakerCooldownMinMs`, `breakerCooldownMaxMs`, `lockTimeoutMs`, `statementTimeoutMs`, `idleInTransactionTimeoutMs` (15000), `dbPoolMax` (10), `dbAcquireTimeoutMs` (3000), `walletMaxInFlight`, `walletMaxQueue`, `walletMaxWaitMs`, `messageMaxFailures`, `shutdownGraceMs`).
- Rules: `APP_ROLES` is a comma list, default all four, unknown role is an error; `consumer` needs `SQS_COMMAND_QUEUE_URL` and `SQS_DLQ_URL`, `publisher` needs `SQS_EVENTS_QUEUE_URL`; when both the command and the events URL are set and equal the boot fails; `FAULT_INJECTION` must be empty or one of `FAULT_POINTS`, and a non-empty value with `NODE_ENV` other than `test` fails the boot (A-7, config half); a timing variable must be a positive integer (`"false"`, `"0x10"`, `"1e3"` are errors); `NODE_ENV` unset is an error (no silent `development` default for a service that can run hooks); `PORT` 1 to 65535.
- `logger.ts`: `type LogFields = { event: string; correlationId?: string; messageId?: string; transactionId?: string; walletId?: string; providerId?: string; errorCode?: string; durationMs?: number; attempt?: number }`; `log.info|warn|error(fields: LogFields)` (a field outside the type is a compile error); `runWithCorrelation<T>(correlationId: string, fn: () => T): T` and `currentCorrelationId(): string | undefined` over `AsyncLocalStorage`; the logger adds `correlationId` from the context when the call does not pass one and the instance id as `instanceId`.

- [ ] **Step 1: Write the failing tests** (plain `test`): defaults and overrides for every timing; each rule above as its own test including the password never appearing in a message; roles parsing; the logger writes one JSON line per call with the four allowed ids, adds the context correlation id, and (`// @ts-expect-error`) refuses `amount`, `playerId`, `balance`; two concurrent `runWithCorrelation` scopes keep separate ids across `await`.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test src/config src/shared/logger.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** with zod for the env schema and a small explicit integer parser (not `Number()` coercion).
- [ ] **Step 4: Run to verify they pass**

Run: `bun test src/config src/shared/logger.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(app): typed configuration and structured logging`.

### Task 2: The database layer

**Files:**

- Create: `src/database/database.ts`, `src/database/db-error.ts`, `src/database/entities.ts`, `test/support/app-db.ts`
- Modify: `src/database/orm.ts` (create the ORM with `connect: false`: a boot with Postgres down must not crash the process)
- Test: `test/integration/app/database.test.ts`

**Interfaces:**

- `interface Tx { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>; execute(sql: string, params?: unknown[]): Promise<number> }` (both go through `(em.getTransactionContext() as Knex.Transaction).raw`; `execute` returns `rowCount`).
- `class Database`: `static create(o: { databaseUrl: string; poolMax: number; acquireTimeoutMs: number; lockTimeoutMs: number; statementTimeoutMs: number; idleInTransactionTimeoutMs: number; queryTimeoutMs?: number; connectTimeoutMs?: number; onQuery?: (sql: string) => void }): Promise<Database>` (`queryTimeoutMs` is the **client-side** bound handed to the `pg` connection, default `statementTimeoutMs + 1000`, and `connectTimeoutMs` default 2000: a frozen server never answers, so the server-side `statement_timeout` cannot fire and only these two make a request fail in bounded time; both errors are `TRANSIENT_INFRA`); `transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>` (new `em.fork()`, `em.transactional`, the first statement is the single `set_config` call for the three timeouts; on `40P01` or `40001` it re-runs `fn` in a new transaction, at most 3 attempts in total; other errors are rethrown as `DbError`); `read<T>(sql: string, params?: unknown[]): Promise<T[]>` (autocommit on the pool through `em.getKnex().raw`); `em(): EntityManager` (a fork, for the read model); `ping(timeoutMs: number): Promise<void>`; `close(): Promise<void>`. `onQuery` is wired to the knex `query` event for tests (A-3 reads the order of statements).
- `class DbError extends Error { kind: DbFailure; sqlstate?: string; constraint?: string; cause: unknown }` and `toDbError(e: unknown): DbError`: uses `classifySqlState`; errors without SQLSTATE that mean "no usable connection" (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, "Connection terminated", "Connection ended unexpectedly", "Timeout acquiring a connection", a tarn `TimeoutError`) are `TRANSIENT_INFRA`; anything else `UNKNOWN`.
- `entities.ts`: six `EntitySchema`s over row interfaces (`WalletRow`, `WagerTransactionRow`, `LedgerEntryRow`, `InboxMessageRow`, `OutboxMessageRow`, `MessageFailureRow`), never over domain classes; `numeric` columns typed `string`, `uuid` as `uuid`, timestamps `Date`, `outbox_messages.seq` as `string` with `columnType: 'bigint'`, `payload` as `json` with `columnType: 'jsonb'`. `createOrm` takes `entities`.
- `app-db.ts`: `useAppDb(opts?: Partial<DatabaseOptions>): () => Promise<{ db: Database; owner: SqlClient; queries: string[]; url: string }>` (lazy; a schema database from `useSchemaDb`, the `Database` connected as `wagering_app`, `queries` filled by `onQuery`, everything closed in `afterAll`).

- [ ] **Step 1: Write the failing tests** (`needs('schema')`): a transaction commits its writes and a throw rolls them back; `?` placeholders bind (a value `"x'; drop table wallets; --"` is stored verbatim and the table survives) and `numeric` comes back as a string; the first statement of a transaction sets the three timeouts (read them back with `current_setting` in the same transaction) and they do not leak to the next transaction on the same pooled connection; a `lock_timeout` hit while another connection holds `FOR NO KEY UPDATE` is a `DbError` with `kind 'LOCK_TIMEOUT'`, sqlstate `55P03`, and `fn` ran once; a `fn` that throws a `40P01`-coded error on its first call and succeeds on its second is run twice, in two different transactions (`txid_current()` differs), and a `fn` that always throws it fails after exactly 3 runs; a `23514` violation is `kind 'INVARIANT'` with the constraint name; a refused connection (`postgres://...:1/...` URL) is `TRANSIENT_INFRA` and `Database.create` itself does not throw; a query and a new connection against a `blackhole` proxy reject as `TRANSIENT_INFRA` within `queryTimeoutMs` and `connectTimeoutMs` (plus a small margin), not after the 5 s statement timeout, and the pool is usable again after `forward`; `ping` rejects within its timeout against a blackhole (use the plan 1 `tcp-proxy` in `blackhole` mode); the six entity schemas load (`orm.getMetadata()` has six entities) and `em().find(WalletRow, {})` reads a seeded wallet with `balance` as a string.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/app/database.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.** Keep `Tx` free of ORM types in its signature so repositories and the use case are testable and readable.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/app/database.test.ts test/integration/orm-dead-connections.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(db): Database with transactions, timeouts, retry of deadlocks and typed errors`.

### Task 3: Error catalog, problem filter and edge schemas

**Files:**

- Create: `src/shared/errors.ts`, `src/shared/http/problem.filter.ts`, `src/shared/http/edge.ts`, `src/shared/cursor.ts`, `src/modules/wagering/http/wagering.schemas.ts`, `src/modules/wallet/http/wallet.schemas.ts`
- Test: `src/shared/errors.test.ts`, `src/shared/cursor.test.ts`, `src/modules/wagering/http/wagering.schemas.test.ts`, `src/modules/wallet/http/wallet.schemas.test.ts`

**Interfaces:**

- `errors.ts`: `type ErrorCode` (every code of DESIGN 7 plus `ROUTE_NOT_FOUND`, `INVALID_CURSOR`, `TRANSACTION_NOT_FOUND`); `ERROR_CATALOG: Record<ErrorCode, { status: number; retryable: boolean; retryAfterS?: number }>`; `class AppError extends Error { code: ErrorCode; status: number; retryable: boolean; retryAfterS?: number; constructor(code: ErrorCode, o?: { status?: number; detail?: string }) }` (the optional `status` is for `WALLET_NOT_FOUND` only: 422 by default, 404 on GET); `toAppError(e: unknown): AppError` maps `AppError` as is, `DbError` by kind (`RETRY_TRANSACTION` exhausted and `TRANSIENT_INFRA` give `TRANSIENT_DB_ERROR` or `DEPENDENCY_UNAVAILABLE` (the latter for connection and pool errors), `LOCK_TIMEOUT` gives `LOCK_TIMEOUT`, `INVARIANT` gives `INTERNAL_INVARIANT_VIOLATION`, `UNKNOWN` gives `INTERNAL_ERROR`), `ZodError` and body-parser errors to `INVALID_PAYLOAD`, an Express 404 to `ROUTE_NOT_FOUND`, everything else `INTERNAL_ERROR`.
- `problem.filter.ts`: a Nest `ExceptionFilter` that answers `application/problem+json` `{ type: 'about:blank', title, status, errorCode, detail?, correlationId, retryable }` and the `Retry-After` header from the catalog; it logs `error`-level only for 5xx.
- `edge.ts`: `const uuidLower`, `const text(max)` (1..max, `^\P{Cc}+$` with the `u` flag), `parseMoney` (uses `Money.from`, issue path `money` becomes `INVALID_MONEY`), and `parseOrThrow<T>(schema, data): T` that turns a `ZodError` into an `AppError`: a path under `money` is `INVALID_MONEY`, the `kind` path is `INVALID_KIND`, anything else `INVALID_PAYLOAD`.
- `wagering.schemas.ts`: `submitBodySchema` (strict: `providerId` text 64, `externalTransactionId` text 128, `playerId` and `walletId` lowercase uuid, `roundId` and `gameId` text 64, `kind` one of BET, WIN, LOSS, REFUND, ROLLBACK, `money`, optional `referenceExternalTransactionId` text 128), `idempotencyKeySchema` (header, text 255), `parseSubmit(body: unknown, header: string | undefined): SubmitCommand` where `SubmitCommand = { providerId; externalTransactionId; idempotencyKey; playerId; walletId; roundId; gameId; kind: SubmittedKind; money: Money; referenceExternalTransactionId?: string; payloadHash: string }` (REFUND or ROLLBACK without a reference is `INVALID_PAYLOAD`; LOSS may carry `0.00`; the others must be above zero, otherwise `INVALID_MONEY`).
- `wallet.schemas.ts`: `createWalletSchema` (`playerId` lowercase uuid, `initialBalance` money, zero allowed), `walletIdParam`.
- `cursor.ts`: `encodeCursor(walletId: string, walletVersion: number): string` (base64url of the canonical JSON `{"v":<n>,"w":"<id>"}`) and `decodeCursor(cursor: string, walletId: string): number` which throws `AppError('INVALID_CURSOR')` when the text is not base64url, not JSON of exactly those two keys, not the canonical re-encoding, for another wallet, or `v` below 1.

- [ ] **Step 1: Write the failing tests:** one row per catalog entry (status and retryable and `Retry-After` presence, including that `LOCK_TIMEOUT`, `WALLET_BUSY`, `TRANSIENT_DB_ERROR`, `DEPENDENCY_UNAVAILABLE` carry `Retry-After: 1` and 4xx do not); `toAppError` for each source above including a `DbError` of every `kind` and a plain `Error('select * from wallets ...')` whose message must not appear in the result; the filter through a tiny Nest app (a test controller that throws each kind) asserting body shape, `content-type: application/problem+json`, the `correlationId` echoed from the request header `x-correlation-id` or generated; the schema table (U-M2 inputs through the schema, a number for `amount`, an unknown field, `null` reference, uppercase UUID, NUL in every text field, `kind: 'OPENING'` giving `INVALID_KIND`, a BET of `0.00` giving `INVALID_MONEY`, a LOSS of `0.00` accepted, REFUND with no reference, header missing or empty or 256 chars or with a control character giving `MISSING_IDEMPOTENCY_KEY` or `INVALID_PAYLOAD`); `parseSubmit` computes the hash with `businessHash` and ignores the header for it; cursor round trip, a non-canonical encoding (extra whitespace or key order), another wallet's cursor, `{"v":0}` and garbage are all `INVALID_CURSOR`.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test src/shared src/modules/wagering/http src/modules/wallet/http`
Expected: FAIL.

- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**

Run: `bun test src/shared src/modules/wagering/http src/modules/wallet/http`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(http): error catalog, problem+json filter, edge schemas and cursor`.

### Task 4: Repositories and wallet creation

**Files:**

- Create: `src/modules/wallet/infrastructure/wallet.repository.ts`, `ledger.repository.ts`, `src/modules/wagering/infrastructure/transaction.repository.ts`, `src/modules/messaging/infrastructure/outbox.repository.ts`, `src/modules/wallet/application/create-wallet.ts`
- Test: `test/integration/app/repositories.test.ts`, `test/integration/app/create-wallet.test.ts`

**Interfaces** (every method takes the `Tx` first; SQL only, no ORM calls; each maps rows to the domain types of plan 3):

- `WalletRepository`: `lockForUpdate(tx, id): Promise<Wallet | undefined>` (`... FOR NO KEY UPDATE`), `insert(tx, wallet)`, `updateBalance(tx, wallet, expectedVersion): Promise<void>` (`UPDATE wallets SET balance = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?`, throws `InvariantError` unless exactly one row changed).
- `LedgerRepository`: `insert(tx, entry: WalletLedgerEntry)`.
- `TransactionRepository`: `findIdentities(runner: Tx | Database, providerId, idempotencyKey, externalTransactionId): Promise<{ byKey?: StoredRow; byExternal?: StoredRow }>` (one statement with `(idempotency_key = ? OR external_transaction_id = ?)`; `StoredRow` carries the identity fields, status, failure code, kind, result balance, reference id, wallet id), `claim(tx, tx: WagerTransaction): Promise<boolean>` (`INSERT ... ON CONFLICT DO NOTHING RETURNING id`, true when a row came back), `findReference(tx, providerId, referenceExternalTransactionId): Promise<ReferenceView | undefined>` (including `reversed` through `EXISTS (... status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK'))`), `finalize(tx, state)` (the `UPDATE` to a final or `PENDING_REFERENCE` status with processed_at, failure code, reference id, result balance, expires_at, next_attempt_at), `insertFailed(tx, ...)` (`ON CONFLICT DO NOTHING`), `insertProcessedOpening(tx, ...)`.
- `OutboxRepository`: `insert(tx, event: IntegrationEvent<unknown>)`.
- `createWallet`: `CreateWallet.execute(cmd: { playerId: string; initialBalance: Money }, ctx: { correlationId: string }): Promise<{ id; playerId; balance: MoneyProps; version: number }>`; one transaction: insert wallet (version 1), and when the balance is above zero the `OPENING` transaction (inserted `PROCESSED` with its result balance), the `CREDIT` entry at version 1 and the `WalletBalanceChanged` event; a `23505` on `uq_wallet_player_currency` is `AppError('WALLET_ALREADY_EXISTS')`. The wallet id comes from `IdGenerator`.

- [ ] **Step 1: Write the failing tests** (`needs('schema')`, through `useAppDb`): per repository method one test against the real schema (lock then update with the right version; update with a stale version throws; claim true then false for the same key, false for the same external id under another key; `findIdentities` finds each side independently; `findReference` reports `reversed` only after a PROCESSED reversal and not after a REJECTED one; `finalize` for each of PROCESSED, REJECTED, PENDING_REFERENCE leaves a row that satisfies every CHECK); wallet creation: `1000.00` gives version 1, one `OPENING` transaction, one `CREDIT` entry at version 1 with before `0.00`, one `WalletBalanceChanged` event, the invariant helpers pass; `0.00` gives version 1, no transaction, no entry, no event; the same player and currency twice is `WALLET_ALREADY_EXISTS`; the same player in another currency works; a balance above the column capacity (`1000000000000000000.00`) is rejected by `Money.from` before the database.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/app`
Expected: FAIL.

- [ ] **Step 3: Implement.** `IdGenerator` and `Clock` come from `src/shared/ports.ts` and are constructor parameters, so tests pass fixed ones.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/app`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(wallet): repositories and wallet creation with the opening entry`.

### Task 5: The use case `ProcessWagerTransaction` (in process)

**Files:**

- Create: `src/modules/wagering/application/process-wager-transaction.ts`, `src/modules/wagering/application/wallet-admission.ts`, `src/modules/observability/metrics.ts`
- Test: `src/modules/wagering/application/wallet-admission.test.ts`, `test/integration/app/process-wager.test.ts`, `test/integration/app/lock-order.test.ts`

**Interfaces:**

- `class WalletAdmission`: `constructor(o: { maxInFlight: number; maxQueue: number; maxWaitMs: number })`, `run<T>(walletId: string, fn: () => Promise<T>): Promise<T>`: at most `maxInFlight` run per wallet, others wait in a FIFO queue of at most `maxQueue`; a full queue or a wait over `maxWaitMs` throws `AppError('WALLET_BUSY')` without running `fn`; other wallets are never blocked; a rejected `fn` frees its slot; entries leave the map when idle. In-memory optimisation only, never the guarantee.
- `metrics.ts`: `class AppMetrics` over a `prom-client` `Registry` of its own, with every metric of the contract registered at construction (names and labels of TEST-DESIGN section 3: `wager_transactions_total{status,kind}`, `idempotent_replays_total`, `idempotency_conflicts_total`, `retries_total`, `dlq_messages_total`, `wallet_lock_wait_seconds`, `wallet_lock_timeouts_total`, `outbox_lag_seconds`, `outbox_pending_total`, `outbox_published_total`, `circuit_breaker_open`, `reconciliation_mismatch_total`, plus `idempotency_unique_retry_total`, `reversal_unique_violation_total`, `http_request_duration_seconds`), methods used by the use case: `transaction(status, kind)`, `replay()`, `conflict()`, `lockWait(seconds)`, `lockTimeout()`, `uniqueRetry()`, `reversalViolation()`; `render(): Promise<string>`.
- `type SubmitSource = { type: 'HTTP' } | { type: 'SQS'; consumerName: string; messageId: string; envelopeHash: string }` (the SQS branch is implemented in plan 5; in this plan a `SQS` source throws `Error('not implemented')` inside a clearly marked branch).
- `interface SubmitResult { transactionId: string; status: 'PROCESSED' | 'REJECTED' | 'PENDING_REFERENCE'; failureCode?: RejectionCode; balance?: MoneyProps; idempotentReplay: boolean }` (`balance` absent for `PENDING_REFERENCE`).
- `ProcessWagerTransaction.execute(cmd: SubmitCommand, ctx: { correlationId: string; source: SubmitSource }): Promise<SubmitResult>`; throws `AppError` for `WALLET_NOT_FOUND` (status 422), `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`, the transient and the `FAILED` cases. Constructor takes `Database`, `WalletAdmission`, the repositories, `AppMetrics`, `Clock`, `IdGenerator` and the pending timings.
- Steps as the Global Constraints. Events written inside the transaction: `PROCESSED` writes `WagerTransactionProcessed` and, when the balance moved, `WalletBalanceChanged`; `LOSS` writes `Processed` only, with the unchanged balance and version; `REJECTED` writes `WagerTransactionRejected`; a first `WAIT` writes `PENDING_REFERENCE` with `expires_at = created_at + pendingTtlMs`, `next_attempt_at = now + pendingBackoffMs(0)` and one `WagerTransactionPendingReference`. `eventId` from `IdGenerator`, `correlationId` from the context, `causationId` the transaction id. A `23505` on `uq_tx_single_reversal` at the final update re-runs the whole use case once (counted by `reversalViolation()`), which then answers `ALREADY_REVERSED`. Metrics for status, replay, conflict are updated after the commit, never inside the transaction function.

- [ ] **Step 1: Write the failing tests.** `wallet-admission.test.ts` (plain, real timers of tens of ms): one in flight per wallet in order; another wallet runs while the first is stuck; the queue limit and the wait limit give `WALLET_BUSY` and `fn` never runs; a throwing `fn` frees the slot; idle wallets are forgotten (a size accessor). `process-wager.test.ts` (`needs('schema')`, in process through `useAppDb`, fixed clock and ids): BET processed (version, balance, ledger entry, three rows' states, events `Processed` and `BalanceChanged`); BET without funds rejected and committed (no ledger, `Rejected` event, wallet untouched, result balance stored); WIN, LOSS (no entry, no version change, `Processed` only), REFUND, ROLLBACK of each referenceable kind with the directions of U-R8, REFUND after WIN accepted; WALLET_NOT_FOUND persists nothing and the same key works later; wrong player and currency mismatch persisted as `REJECTED` (a `CURRENCY_MISMATCH` replay returns the wallet's currency in `balance`); replay (same body) returns the stored result with `idempotentReplay: true` and writes nothing (row counts equal) for PROCESSED, REJECTED and PENDING_REFERENCE; conflicts: same key another payload, same external id another key, key and external id in two rows; a REFUND with no BET becomes `PENDING_REFERENCE` with one event and the schedule columns; two REFUND of one BET in parallel give exactly one PROCESSED (the other `ALREADY_REVERSED`); BET then REFUND then ROLLBACK(BET) is rejected `ALREADY_REVERSED` with the balance intact; ROLLBACK of the REFUND debits; atomicity (I-2.2): for each of `outbox_messages`, `wallet_ledger_entries` and `wallets` install a `BEFORE INSERT OR UPDATE` trigger that raises, run a BET, and assert it fails, nothing was written (transactions, ledger, outbox) and the wallet is unchanged, then drop the trigger and the same BET succeeds; the deferred balance trigger makes a use case bug (skip the wallet update) fail at commit and end as `FAILED`: simulate with a subclass or a repository stub that skips `updateBalance` and assert the result is `INTERNAL_INVARIANT_VIOLATION`, a `FAILED` row exists, replay repeats the 500, and the wallet is intact (this is the one place a repository is replaced by a fake: it is not `pg` or SQS); `40P01` retried then succeeds; `55P03` with a held lock is `LOCK_TIMEOUT` after ~`lockTimeoutMs`, counted. `lock-order.test.ts` (`needs('schema')`, A-3 app half): with `queries` captured, the `for no key update` statement comes before the claim insert and before any other statement that mentions the wallet in an insert; a replay through the shortcut issues no `for update`, `for no key update` or `insert`; two parallel first-time requests for one wallet never raise `40P01` (20 repetitions); **replay and conflict do not wait for the wallet lock** (hold the wallet with `holdRowLock`, a replay answers in under 500 ms, a different payload answers `IDEMPOTENCY_CONFLICT` in under 500 ms); **winner left open** (A-4: a raw transaction locks the wallet and inserts the claim row and the effect by hand, the duplicate request waits, the winner commits, the duplicate answers as a replay with `idempotentReplay: true` and one effect) and **winner rolled back** (the duplicate becomes the winner, one effect).
- [ ] **Step 2: Run to verify they fail**

Run: `bun test src/modules/wagering/application test/integration/app`
Expected: FAIL.

- [ ] **Step 3: Implement** the admission, the metrics registry and the use case. Keep the steps in one function readable top to bottom, with the decision and write phase in a private method `decideAndWrite(tx, wallet, row, ...)` that plan 7 reuses for the worker.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test src/modules/wagering/application test/integration/app`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(wagering): ProcessWagerTransaction with the single lock order`.

### Task 6: Application bootstrap, roles, health live, shutdown skeleton

**Files:**

- Create: `src/main.ts`, `src/bootstrap/create-app.ts`, `src/bootstrap/app.module.ts`, `src/bootstrap/shutdown.ts`, `src/database/database.module.ts`, `src/modules/observability/health.controller.ts`, `health.registry.ts`
- Modify: `.env.test` (`CAPS=schema,domain,health`), `test/concurrency/_setup.ts` (the cluster's `DATABASE_URL` goes through `appUrl(db.url)` from `test/support/app-role.ts` whenever the suite uses the app's own migrations, so the app under test runs as `wagering_app` and a missing grant fails a spec, not production; suites on the fixture migrations of plan 1 keep the owner URL)
- Test: `src/bootstrap/shutdown.test.ts`, `test/integration/app/boot.test.ts`

**Interfaces:**

- `createApp(config: Config, overrides?: { clock?: Clock; ids?: IdGenerator }): Promise<{ app: INestApplication; close(): Promise<void> }>`: builds the Nest app with the Express adapter, registers the problem filter globally, a middleware that sets the correlation id from `x-correlation-id` (or a new uuid) and answers it in the same header, the JSON body parser with a 100 kb limit, and the modules of the configured roles. `main.ts`: `loadConfig(process.env)` (on `ConfigError` print the message and exit 1), `createApp`, `listen(port, '127.0.0.1')`, register shutdown.
- Module map: `http` registers the wallet and wagering controllers (tasks 7 to 9); `consumer`, `publisher`, `worker` map to `undefined` for now. The health controller and the metrics controller are always registered, so a publisher-only instance still answers `/health/live`.
- `HealthRegistry`: `register(name: string, check: () => Promise<'up' | 'down' | 'closed' | 'open'>)`; `GET /health/live` is `200 { status: 'ok', instanceId, pid }`; `GET /health/ready` runs the checks in parallel, each limited to 1000 ms, and answers `200` or `503` with `{ status: 'ok' | 'degraded', checks: { name: value } }`. This plan registers `postgres` (`Database.ping`, which must not hold a pool connection when Postgres is frozen: a dedicated short-lived `pg.Client` with a 1000 ms connect and query timeout, destroyed on failure).
- `registerShutdown(o: { stoppers: { name: string; stop(): Promise<void> }[]; graceMs: number; exit?: (code: number) => void }): { trigger(signal: string): Promise<void> }`: handles `SIGTERM` and `SIGINT` once (never `enableShutdownHooks`), stops in order, sets readiness to `degraded` first, exits 0 when all stops finish within `graceMs`, otherwise a watchdog exits 1. Plan 5 adds the consumer to the stoppers.

- [ ] **Step 1: Write the failing tests:** `shutdown.test.ts` (plain; fake stoppers and a fake `exit`): stoppers run in order and the exit code is 0; a stopper that hangs past the grace gives exit 1 from the watchdog; a second signal does nothing; a stopper that throws still lets the rest run and exits 1. `boot.test.ts` (`needs('health')`, one real instance through `startCluster({ n: 1, ... })` with the env of `bootSuite`): `live` answers with the instance id and the child's pid; `ready` is 200 with `checks.postgres: 'up'`; a roles list without `http` still answers `live`; boot with an unreachable `DATABASE_URL` (a closed port) keeps the process alive, `live` 200, `ready` 503 with `postgres: 'down'` (Review Focus 5); invalid config (`FAULT_INJECTION=x` with `NODE_ENV=production`, equal queue URLs) exits 1 with the message on stderr within 3 s; `SIGTERM` exits 0 within the grace; the correlation id header is echoed and a `x-correlation-id` sent is the one logged.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test src/bootstrap test/integration/app/boot.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.** Every injected constructor parameter carries `@Inject(TOKEN)`; use `import type` for types so Bun's transpilation does not break DI.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test src/bootstrap test/integration/app/boot.test.ts` then `bun run test`
Expected: PASS; the cluster tests of plan 1 still pass.

- [ ] **Step 5: Commit** `feat(app): bootstrap by roles, liveness and readiness, graceful shutdown skeleton`.

### Task 7: The write endpoints, and the first black-box specs

**Files:**

- Create: `src/modules/wallet/http/wallet.controller.ts`, `src/modules/wagering/http/wagering.controller.ts`
- Modify: `src/bootstrap/app.module.ts`, `.env.test` (`CAPS=schema,domain,health,submit`)
- Test: `test/integration/http/write-endpoints.test.ts`; the specs `test/concurrency/c1-same-bet.spec.ts` (HTTP variant), `c2-balance-race.spec.ts`, `c3-distinct-wallets.spec.ts`, `c7-reference-first.spec.ts` (the three tests that need no worker) run for the first time

**Interfaces:**

- `POST /wallets` -> `201 { id, playerId, balance, version }`, `409 WALLET_ALREADY_EXISTS`, 400 on a bad body.
- `POST /wagering/transactions` with `Idempotency-Key` -> `201 | 200 | 202 | 422 | 409 | 400 | 503 | 500` per the status map; the body is `{ transactionId, status, balance?, failureCode?, idempotentReplay }`; the status of a replay derives from the stored status. A `SubmitResult` to HTTP mapper lives in the controller file and is the only place that knows the codes.

- [ ] **Step 1: Write the failing tests** through a one-instance cluster (`needs('submit')`): the happy BET, the 25.00 example of the README (`975.00`, version 2); replay is 200 with `idempotentReplay: true` and the same `transactionId`; a REJECTED BET is 422 with `failureCode: 'INSUFFICIENT_FUNDS'` and its replay is 422 again; a REFUND without a BET is 202 and its replay 202; a payload change is 409; wallet not found is 422 `WALLET_NOT_FOUND`; the wallet routes (201, 409). Then run the four spec files named above against the three-instance cluster.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/http/write-endpoints.test.ts`
Expected: FAIL (routes missing).

- [ ] **Step 3: Implement the controllers.** The specs were written in plan 1 and never ran against an app: when one fails, decide whether the app or the spec is wrong; a spec fix needs a `Ruling:` in the ledger saying why the spec was wrong.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/http/write-endpoints.test.ts test/concurrency/c1-same-bet.spec.ts test/concurrency/c2-balance-race.spec.ts test/concurrency/c3-distinct-wallets.spec.ts test/concurrency/c7-reference-first.spec.ts`
Expected: PASS for the tests whose capabilities are enabled; the SQS variants of C-1 and the worker tests of C-7 stay skipped.

- [ ] **Step 5: Commit** `feat(http): wallet and transaction endpoints; C-1, C-2, C-3 pass on three instances`.

### Task 8: Queries and the ledger cursor

**Files:**

- Create: `src/modules/wallet/application/wallet-queries.ts`
- Modify: `src/modules/wallet/http/wallet.controller.ts`, `src/modules/wagering/http/wagering.controller.ts`, `.env.test` (add `queries`)
- Test: `test/integration/http/queries.test.ts`

**Interfaces:**

- `GET /wallets/:id` -> `{ id, playerId, balance, version }`; `GET /wallets/:id/ledger?cursor&limit` -> `{ items: [{ id, transactionId, direction, money, balanceBefore, balanceAfter, walletVersion, createdAt }], nextCursor?: string }` ordered by `walletVersion` descending, `limit` 1 to 200 (default 50, others are 400 `INVALID_PAYLOAD`), `limit + 1` rows read to know whether there is a next page; `GET /wagering/transactions/:id` and `GET /providers/:providerId/wagering/transactions/:externalTransactionId` -> `{ transactionId, providerId, externalTransactionId, walletId, kind, status, money, failureCode?, balance?, referenceTransactionId?, createdAt, processedAt? }`; unknown wallet or transaction is 404 with the same `errorCode` as everywhere (`WALLET_NOT_FOUND` with status 404 here). Reads use the entity schemas through `Database.em()` with `disableIdentityMap`.

- [ ] **Step 1: Write the failing tests** (`needs('queries')`): each endpoint's shape, 404s, a malformed or uppercase id is 400; ledger pagination with 120 entries and `limit` 50 walks three pages without duplicate or gap; inserts between pages (new BETs while paging) never repeat or skip an entry of the original snapshot and the new ones appear only on a fresh first page (I-7.4); a cursor of another wallet, a hand-edited cursor and garbage are 400 `INVALID_CURSOR`; the `CURRENCY_MISMATCH` transaction is consultable by id and by provider and external id with its own currency (I-7.3); `GET` of a `PENDING_REFERENCE` transaction shows the status and no balance.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/http/queries.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/http/queries.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(http): wallet, ledger and transaction queries`.

### Task 9: Reconciliation

**Files:**

- Create: `src/modules/wallet/application/reconcile-wallet.ts`
- Modify: `src/modules/wallet/http/wallet.controller.ts`, `.env.test` (add `reconcile`)
- Test: `test/integration/http/reconcile.test.ts`

**Interfaces:**

- `POST /wallets/:id/reconciliation` -> `{ walletId, storedBalance, calculatedBalance, difference, consistent, checkedEntries }`, read only, **one SQL statement** over the wallet and its entries: anchor (the first entry starts at `0.00`), arithmetic per entry, continuity (`lag(balance_after)` equals `balance_before` and versions run `1..n` or `2..n+1` consecutively), and an independent sum (`credits - debits`, `::numeric(38,2)`, `0` for no entries) compared with the stored balance and with the last `balance_after`. `calculatedBalance` is the independent sum, `difference` is `stored - calculated` computed by the database. An inconsistency answers 200 with `consistent: false`, logs `error` once with `walletId` and the failing rules, and increments `reconciliation_mismatch_total` once per run. Unknown wallet is 404 `WALLET_NOT_FOUND`.

- [ ] **Step 1: Write the failing tests** (`needs('reconcile')`): a wallet with opening, bets and a refund is `consistent: true` with `checkedEntries` right; an empty wallet (balance 0, no entries) is consistent with 0 entries; **corrupt one thing at a time** on a per-test wallet using the owner connection of the suite database: disable the single guard trigger that protects that thing (`ALTER TABLE ... DISABLE TRIGGER <name>`), drop the CHECK for the arithmetic case, corrupt, and expect `consistent: false` each time for the wallet balance, the first entry's `balance_before`, one entry's arithmetic, a gap in the chain, and a duplicated version; the metric moved by exactly 1 per reconciliation and a log line with `event: 'reconciliation_mismatch'` appeared in the instance logs; **concurrent BETs during reconciliation never produce a false divergence** (30 reconciliations while 200 BETs run on the same wallet, all `consistent: true`).
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/http/reconcile.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.** Document in the code header that it is O(entries) per wallet and that no timing is promised.
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/http/reconcile.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(wallet): single-statement reconciliation`.

### Task 10: Metrics, readiness details and the log contract

**Files:**

- Create: `src/modules/observability/metrics.controller.ts`
- Modify: `src/modules/observability/metrics.ts` (collectors for the two database gauges), `src/bootstrap/app.module.ts`, `.env.test` (add `metrics`)
- Test: `test/integration/http/metrics-health.test.ts`

**Interfaces:**

- `GET /metrics` is the registry text. `outbox_pending_total` and `outbox_lag_seconds` are gauges with a `collect()` that reads the database (`count(*)` and `extract(epoch from now() - min(created_at))` of rows with `published_at IS NULL AND failed_at IS NULL`, `0` lag when none) through `Database.read`; **when the read fails the gauge keeps no value for that scrape** (a failed collector never fabricates zero) and `metrics_collect_errors_total` increments. They are database-wide, so scrapers take the max across instances (documented in the code).
- `http_request_duration_seconds{route,method,status}` histogram from a middleware; route labels use the route pattern, never the raw path.

- [ ] **Step 1: Write the failing tests** (`needs('metrics')`, `needs('health')`): every contract metric name is exposed at boot with zero values and `ApiClient.metric` reads each; one BET moves `wager_transactions_total{status="PROCESSED",kind="BET"}` by 1 and a replay moves `idempotent_replays_total` by 1 and nothing else; a conflict moves `idempotency_conflicts_total`; `wallet_lock_wait_seconds_count` increases with each financial request; `outbox_pending_total` equals the unpublished rows (no publisher yet, so every event of the test is pending) and `outbox_lag_seconds` is above zero after a wait and zero when empty; with Postgres cut by a TCP proxy (`bootSuite({ proxies: true })`, `pg.drop()`) `/metrics` still answers 200, the two gauges are absent, and `metrics_collect_errors_total` rises; `ready` is 503 with `postgres: 'down'` and returns to 200 after `restore()`, with no restart; **the log contract**: after a mixed run (BET, replay, conflict, rejection, bad payload) every JSON line of the instance logs parses, none contains a key named `amount`, `balance`, `money`, `playerId`, `payload`, `detail` or `initialBalance`, no line contains the amount strings used in the run, and the `transactionId` and `walletId` of a processed BET appear.
- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/integration/http/metrics-health.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**

Run: `bun test test/integration/http/metrics-health.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(observability): Prometheus metrics with honest collectors and the log contract`.

### Task 11: The HTTP tables (I-7.1, I-7.7, I-7.8)

**Files:**

- Test: `test/integration/http/status-table.test.ts`, `edge-table.test.ts`, `catalog-table.test.ts`

**Interfaces:** none produced; these are black-box tables over one three-instance cluster that protect the contract.

- [ ] **Step 1: Write the tests** (`needs('submit')`, `needs('queries')`):
  - **I-7.1 status table**, one parameterised row per case, each with its replay: new BET 201 and replay 200; REJECTED 422 and replay 422 with the same `failureCode`; PENDING_REFERENCE 202 and replay 202; a REJECTED that was PENDING first resolves later (plan 7 fills the resolved rows; here the row only asserts 202); 400 missing header; 409 key reuse; 409 external id under another key; 422 `WALLET_NOT_FOUND`; `FAILED` 500 replay (insert the `FAILED` row with the owner connection) and its replay; 503 with `Retry-After` when the wallet is held by `holdRowLock` longer than `LOCK_TIMEOUT_MS` (started with 500) and `WALLET_BUSY` when the queue limit is lowered by env; never a 500 for those.
  - **I-7.7 edge table**: NUL in the body, in a path parameter and in `Idempotency-Key`; uppercase UUID in body, path and query; unknown field; `null` for the reference; number for `amount`; `OPENING` as kind; empty body; invalid JSON; 101 kb body; wrong content type: each is 400 with a stable `errorCode` and never 5xx.
  - **I-7.8 catalog**: for every entry of `ERROR_CATALOG` that an HTTP request can trigger, one request provoking it asserts status, `errorCode`, `retryable`, `Retry-After` and `content-type`; an unknown route and an unsupported method use the same body shape (`ROUTE_NOT_FOUND`).
- [ ] **Step 2: Run them**

Run: `bun test test/integration/http`
Expected: PASS, or failures that are real app bugs: fix the app, keep the table as written unless a row contradicts the Global Constraints (then a ledger `Ruling:`).

- [ ] **Step 3: Commit** `test(http): status, edge and catalog tables`.

### Task 12: Drift guard, scans, ADRs and wrap-up

**Files:**

- Create: `docs/adr/0004-lock-order.md`, `0005-idempotency.md`, `0006-reversals.md`
- Test: `test/integration/schema/drift.test.ts` (I-1.10), `test/meta/source-scans.test.ts` (A-1, rest)

**Interfaces:** none.

- [ ] **Step 1: Write the tests:** **drift (I-1.10)** (`needs('schema')`): for each entity schema, its table and every mapped column exist in `information_schema.columns` with a compatible type, and every column of those tables is mapped (an unmapped column is drift); negative control: add a column to a cloned database and the check fails, drop one and it fails. **scans:** no `FOR UPDATE` without `SKIP LOCKED` in any `.ts` or `.sql` under `src/` (strings and templates included; negative control on a temp file); no file under `src/` outside tests imports `pg` Pool or Client except `src/modules/observability` (the ping) and `src/database`; no `parseFloat` and no `Number(` in a file whose path contains `money`; `src/**/domain` untouched by the Express or Nest decorators (the plan 3 guard already runs).
- [ ] **Step 2: Run them**

Run: `bun test test/integration/schema/drift.test.ts test/meta/source-scans.test.ts`
Expected: PASS.

- [ ] **Step 3: Write the three ADRs** (Nygard, accepted, short): lock order and why (the `FOR KEY SHARE` trap, rejected: optimistic with retry, atomic conditional update, advisory lock, claim first as E1 alternative, kept for plan 8 only if the duplicate burst fails); idempotency (per-provider keys, hash, classification, rejection is a result); reversals (one per reference of any kind, REFUND after WIN accepted, why the literal reading was rejected).
- [ ] **Step 4: Run the whole suite and typecheck**

Run: `bun run test` and `bun run typecheck`
Expected: PASS with `CAPS=schema,domain,health,submit,queries,reconcile,metrics`.

- [ ] **Step 5: Commit** `test(app): drift guard, source scans and the plan 4 ADRs`.
