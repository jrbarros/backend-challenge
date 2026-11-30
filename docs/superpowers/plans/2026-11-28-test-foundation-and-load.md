# Test Foundation, Spec Acceptance Suite and Load Test Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the test harness, the spec-mandated concurrency and outage acceptance tests (written first, skipped until the app capability exists) and the `bun run test:load` load test, so every later plan implements against executable tests.

**Architecture:** Black-box tests spawn real `bun` processes of the app against real PostgreSQL and LocalStack in containers. Shared helpers live in `test/support`. Acceptance tests declare the capabilities they need (`needs('submit')`) and are skipped, and counted, until a later plan turns the capability on with `CAPS`. The load generator is its own Bun program, validated against a stub server before it ever touches the app.

**Tech Stack:** Bun 1.x test runner, TypeScript strict, `pg` (SQL client for tests), `@aws-sdk/client-sqs`, Docker Compose (`postgres:16`, LocalStack pinned by tag and digest).

**Spec:** `analysis/TEST-DESIGN.md` (the catalog this plan implements), `analysis/DESIGN.md` v1.1 (sections 6.9, 8, 9), `analysis/challenge-README.md` sections 8, 13 and 14. Copy all three into the repo under `docs/` before starting; the repo is `jrbarros/backend-challenge`.

**Out of scope for this plan:** unit tests U-x, integration tests I-x and additional tests A-1, A-3 to A-8 belong to plans 2 to 8, written with the code they test (TEST-DESIGN section 10). This plan delivers the harness they use.

**Plan roadmap:** 1 this plan; 2 schema and migrations; 3 domain; 4 use case and HTTP; 5 SQS consumer; 6 outbox and publisher; 7 pending-reference worker; 8 observability, pool, mutation, docs, full load run.

## Global Constraints

- Runtime, package manager and test runner: "Bun 1.x". Language: "TypeScript em modo estrito". Scripts: `test`, `test:unit`, `test:integration`, `test:concurrency`, `test:chaos`, `test:load` (`test:mutation` arrives in plan 8).
- Integration and concurrency tests use "PostgreSQL e LocalStack/MiniStack reais em containers"; "paralelismo real, não mocks sequenciais"; "≥ 3 processos/instâncias simultâneos". No mock of `pg` or of the SQS client in those tests (the only exception is test I-4.3, in plan 6).
- "Invariante final de todos os testes: wallet.balance == saldo reconstruído pelo ledger".
- Money on the wire: `{ "amount": "25.00", "currency": "BRL" }`, scale 2. Mandatory scenario (spec §8): "Saldo inicial 100.00 BRL. Duas apostas de 80.00 BRL ... exatamente uma aposta PROCESSED; a outra REJECTED por saldo insuficiente; saldo final 20.00 BRL; exatamente um lançamento de débito no ledger; nenhum retry duplica o débito".
- Test infrastructure ports: PostgreSQL `55432`, SQS emulator `14566`. Images pinned by tag and digest, never `latest`. Postgres for correctness tests: tmpfs and `fsync=off`. Load profile `full`: `fsync=on`, `synchronous_commit=on`.
- No fixed `sleep` in tests: use `pollUntil` and `holdsFor`. No `TRUNCATE` (the ledger blocks it). One database per suite, one queue set per run.
- Load test: command `bun run test:load`; the report records "ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag"; "Não há meta de RPS". Latency in the open loop is measured from the intended send time.
- The contract between tests and app (env names, health payloads, metric names, table names) is TEST-DESIGN section 3, verbatim. Later plans must honor it.

## Review Focus

- A stale process still holds a test port and answers `/health/live`: the cluster must reject it by `instanceId` and `pid` (Task 5, test "boot fails when another process answers with a different instanceId").
- LocalStack reports healthy before queues exist: the wait helper uses `/_localstack/init/ready`, and queue creation retries (Task 1, test "queues can be created right after waitForInfra").
- Leftovers from one spec leak into the next (outbox rows, queue messages): per-suite database and per-run queue prefix (Task 3, test "two suites never see each other's rows"; Task 6, test "two queue sets are isolated").
- Degenerate load data: zero successful requests, a single sample, durations of zero (Task 15, tests "empty histogram", "single sample", "no ok responses does not divide by zero").
- Coordinated omission: a closed loop hides queueing behind a stalled server (Task 15, test "open loop reports the stall, closed loop does not").

## File Structure

```
package.json  tsconfig.json  bunfig.toml  docker-compose.test.yml  .gitignore
test/support/    env-guard.ts  poll.ts  caps.ts  compose-wait.ts  suite-database.ts  tcp-proxy.ts
                 cluster.ts  api-client.ts  sqs-harness.ts  builders.ts  invariants.ts  sql.ts
                 fixtures/echo-app.ts  fixtures/migrations/*.sql  preload.ts
test/concurrency/ c1-same-bet.spec.ts  c2-balance-race.spec.ts  c3-distinct-wallets.spec.ts  c4-multi-instance.spec.ts
                  c5-crash-after-commit.spec.ts  c6-two-publishers.spec.ts  c7-reference-first.spec.ts  c8-restart.spec.ts
test/chaos/      x1-pg-drop.spec.ts  x2-pg-freeze.spec.ts  x3-sqs-cut.spec.ts  x4-both-down.spec.ts  x5-pool.spec.ts
                 x6-shutdown.spec.ts  x7-ttl-after-outage.spec.ts  x8-emulator-sentinel.spec.ts
test/meta/       no-mocks.test.ts  capabilities.test.ts
test/load/       run-load.ts  stub-server.ts  lib/{histogram,loops,outcome,recorder,reconcile,env-capture,scrape,phases,report}.ts
                 lib/scenarios/{many-wallets,hot-wallet,duplicate-burst,mixed,sqs-path,outbox-lag,sqs-outage,pg-pause}.ts
```

---

### Task 1: Scaffold and test infrastructure

**Files:**

- Create: `package.json`, `tsconfig.json`, `bunfig.toml`, `.gitignore`, `docker-compose.test.yml`, `test/support/compose-wait.ts`
- Test: `test/integration/infra-ready.test.ts`

**Interfaces:**

- Produces: `waitForInfra(opts?: { pgPort?: number; sqsPort?: number; timeoutMs?: number }): Promise<void>` in `test/support/compose-wait.ts`. Constants `TEST_PG_PORT = 55432`, `TEST_SQS_PORT = 14566` exported from the same file.

- [ ] **Step 1: Clone `jrbarros/backend-challenge`, create branch `feat/test-foundation`, copy the three spec documents into `docs/`.**
- [ ] **Step 2: Write `docker-compose.test.yml`:** `name: wagering-test`; `postgres:16` on `55432` with `tmpfs` data and `command: postgres -c fsync=off -c max_connections=300`; LocalStack on `14566` with `SERVICES=sqs`. Pull the image, then pin `image: localstack/localstack:4.4.0@sha256:<digest from docker pull>`; record the digest, never `latest`.
- [ ] **Step 3: Write `package.json` scripts and `tsconfig.json` (`strict: true`); `bunfig.toml` sets `[test] preload = ["./test/support/preload.ts"]` and a 30 s default timeout.** Dev dependencies: `pg`, `@types/pg`, `@aws-sdk/client-sqs`, `typescript`.
- [ ] **Step 4: Write the failing test `test/integration/infra-ready.test.ts`:**

```ts
test("waitForInfra returns when PG and SQS are ready", async () => {
  await waitForInfra();
});
test("queues can be created right after waitForInfra", async () => {
  await waitForInfra();
  const url = await createFifoQueue(`probe-${crypto.randomUUID()}.fifo`); // retries internally
  expect(url).toContain(":14566");
});
```

- [ ] **Step 5: Run `bun test test/integration/infra-ready.test.ts`. Expected: FAIL (`Cannot find module compose-wait`).**
- [ ] **Step 6: Implement `waitForInfra`:** poll `pg_isready`-equivalent (TCP connect plus `select 1` on `127.0.0.1`) and `GET http://127.0.0.1:14566/_localstack/init/ready` until `{"completed": true}`; fail with a clear message ("Docker is not running or the compose stack is down: run `docker compose -f docker-compose.test.yml up -d`") when nothing answers.
- [ ] **Step 7: `docker compose -f docker-compose.test.yml up -d`, then run the test. Expected: PASS.**
- [ ] **Step 8: Commit** `chore: scaffold project and test infrastructure`.

### Task 2: Environment guard, polling and capability gating

**Files:**

- Create: `test/support/env-guard.ts`, `test/support/poll.ts`, `test/support/caps.ts`, `test/support/preload.ts`, `test/support/sql.ts`
- Test: `test/support/env-guard.test.ts`, `test/support/poll.test.ts`, `test/support/caps.test.ts`

**Interfaces:**

- Produces: `assertTestEnvironment(env: Record<string, string | undefined>): void`, throws `EnvGuardError`; `assertConnectedToTestDatabase(sql: SqlClient, expectedName: string): Promise<void>`; `pollUntil<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, opts: { timeoutMs: number; intervalMs?: number; description: string }): Promise<T>`; `holdsFor(fn: () => Promise<void> | void, opts: { durationMs: number; intervalMs?: number }): Promise<void>`; `type Capability = 'schema'|'domain'|'submit'|'queries'|'consumer'|'outbox'|'worker'|'reconcile'|'health'|'metrics'|'fault-hooks'|'pool'`; `needs(...caps: Capability[]): typeof test` returning `test` when all capabilities are in `process.env.CAPS` (comma list, or `all`), else `test.skip`; `skippedByCapability(): Map<Capability, number>`.
- `SqlClient` is defined in `test/support/sql.ts`: `{ query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>; close(): Promise<void> }`, created by `connectSql(url: string): SqlClient` over a `pg` Pool. `holdRowLock(url: string, table: string, id: string): Promise<{ release(): Promise<void> }>` opens a dedicated connection, runs `BEGIN` and `SELECT 1 FROM <table> WHERE id = $1 FOR NO KEY UPDATE`, and keeps it open until `release()` rolls back.

- [ ] **Step 1: Write the failing tests.**

```ts
test.each([
  ["wrong host", "postgres://u:p@db.example.com:55432/wagering_test_x"],
  ["wrong port", "postgres://u:p@127.0.0.1:5432/wagering_test_x"],
  ["wrong database", "postgres://u:p@127.0.0.1:55432/postgres"],
])("guard refuses %s", (_n, url) => {
  expect(() =>
    assertTestEnvironment({ NODE_ENV: "test", DATABASE_URL: url }),
  ).toThrow(EnvGuardError);
});
test("guard refuses MIKRO_ORM_* variables", () => {
  expect(() =>
    assertTestEnvironment({ ...okEnv, MIKRO_ORM_CLIENT_URL: "x" }),
  ).toThrow(/MIKRO_ORM/);
});
test("guard refuses NODE_ENV other than test", () => {
  /* production → throws */
});
test("pollUntil returns the value and reports the last error on timeout", async () => {
  /* both paths */
});
test("holdsFor fails as soon as the condition breaks", async () => {
  /* breaks at 2nd check → rejects */
});
test("needs() skips unless every capability is enabled and counts the skips", () => {
  /* CAPS='submit' vs 'submit,queries' vs 'all' */
});
```

- [ ] **Step 2: Run `bun test test/support`. Expected: FAIL (modules missing).**
- [ ] **Step 3: Implement the four modules.** The guard allows host `127.0.0.1` or `localhost`, port `55432`, database matching `/^wagering_test(_[a-z0-9]+)?$/`, SQS port `14566`; `assertConnectedToTestDatabase` runs `select current_database()`. `preload.ts` registers the `afterEach` hook added in Task 7 (empty for now).
- [ ] **Step 4: Run `bun test test/support`. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): environment guard, polling and capability gating`.

### Task 3: Suite database from a template

**Files:**

- Create: `test/support/suite-database.ts`, `test/support/fixtures/migrations/001-create-probe.sql`
- Test: `test/integration/suite-database.test.ts`

**Interfaces:**

- Consumes: `connectSql`, `SqlClient` (Task 2); `waitForInfra` (Task 1).
- Produces: `type MigrationRunner = (databaseUrl: string) => Promise<void>`; `createSuiteDatabase(opts: { adminUrl: string; migrationsDir: string; runMigrations: MigrationRunner }): Promise<SuiteDatabase>`; `interface SuiteDatabase { name: string; url: string; sql: SqlClient; drop(): Promise<void> }`; `sqlFilesRunner(dir: string): MigrationRunner` (applies `*.sql` in name order, used by tests of this task).

- [ ] **Step 1: Write the failing tests.**

```ts
test("two suites never see each other's rows", async () => {
  const a = await createSuiteDatabase(opts);
  const b = await createSuiteDatabase(opts);
  await a.sql.query("insert into probe(v) values ('a')");
  expect(await b.sql.query("select * from probe")).toHaveLength(0);
});
test("the template is created once per migrations hash, even when suites start in parallel", async () => {
  const dbs = await Promise.all(
    [1, 2, 3, 4].map(() => createSuiteDatabase(opts)),
  );
  expect(await templateCount(opts)).toBe(1);
});
test("changing a migration file creates a different template name", async () => {
  /* sha1 of files */
});
test("drop removes the database even with open connections", async () => {
  /* WITH (FORCE) */
});
test("holdRowLock keeps the row locked until released", async () => {
  /* a second SELECT … FOR UPDATE NOWAIT fails (55P03) before release() and succeeds after */
});
test("the guard rejects an admin URL that is not the test server", async () => {
  /* port 5432 */
});
```

- [ ] **Step 2: Run the file. Expected: FAIL.**
- [ ] **Step 3: Implement.** Template name `wagering_tmpl_<sha1(all migration files).slice(0,12)>`; creation under `pg_advisory_lock(hashtext(name))`; suite name `wagering_test_<random8>`; `CREATE DATABASE … TEMPLATE …`; drop with `DROP DATABASE … WITH (FORCE)`. Always runs `assertTestEnvironment` first.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): per-suite database cloned from a hashed template`.

### Task 4: TCP proxy with drop, blackhole and latency

**Files:**

- Create: `test/support/tcp-proxy.ts`
- Test: `test/support/tcp-proxy.test.ts`

**Interfaces:**

- Produces: `type ProxyMode = 'forward' | 'drop' | 'blackhole'`; `interface TcpProxy { port: number; setMode(m: ProxyMode): void; setLatency(ms: number): void; connections(): number; close(): Promise<void> }`; `startTcpProxy(target: { host: string; port: number }, listenPort?: number): Promise<TcpProxy>`.

- [ ] **Step 1: Write the failing tests against a local echo server.**

```ts
test("forward relays bytes both ways", async () => {
  /* echo returns what was sent */
});
test("drop refuses new connections and closes the open ones", async () => {
  /* connect → refused; open socket gets closed within 100 ms */
});
test("restore (setMode forward) accepts connections again on the same port", async () => {});
test("blackhole accepts the connection, forwards nothing and answers nothing", async () => {
  /* connect succeeds; write; no byte within 300 ms; socket still open (connections() === 1) */
});
test("latency adds at least the configured delay to each chunk", async () => {
  /* setLatency(80) → rtt ≥ 80 ms */
});
```

- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement with `Bun.listen` and `Bun.connect`.** Bun reuses the buffer behind a chunk after the callback returns, so copy each chunk before delaying it (`chunk.slice()`). `drop` closes the listener and destroys sockets; switching back re-listens on the same port.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): tcp proxy with drop, blackhole and latency modes`.

### Task 5: Cluster of real app processes

**Files:**

- Create: `test/support/cluster.ts`, `test/support/fixtures/echo-app.ts`
- Test: `test/support/cluster.test.ts`

**Interfaces:**

- Produces: `interface Instance { id: string; port: number; baseUrl: string; pid: number; kill(signal?: 'SIGTERM' | 'SIGKILL'): Promise<{ exitCode: number | null; signalCode: string | null }>; restart(): Promise<void>; logs(): string }`; `interface Cluster { instances: Instance[]; stopAll(): Promise<void>; assertDistinctProcesses(): void }`; `startCluster(opts: { n: number; entry: string; env: Record<string, string>; rolesPerInstance?: string[][]; bootTimeoutMs?: number }): Promise<Cluster>`.
- The echo fixture serves `GET /health/live` → `{ status: 'ok', instanceId: process.env.INSTANCE_ID, pid: process.pid }`, exits 0 on `SIGTERM`.

- [ ] **Step 1: Write the failing tests using the echo fixture as `entry`.**

```ts
test("starts 3 processes with distinct pids and instanceIds", async () => {
  const c = await startCluster({ n: 3, entry: ECHO, env: {} });
  c.assertDistinctProcesses();
  expect(new Set(c.instances.map((i) => i.pid)).size).toBe(3);
});
test("boot fails when another process answers with a different instanceId", async () => {
  /* occupy the port first */
});
test("SIGKILL reports signalCode SIGKILL and restart brings a new pid on the same port", async () => {});
test("SIGTERM on the fixture exits 0", async () => {});
test("stopAll leaves no process behind", async () => {
  /* kill(0) on every pid throws ESRCH */
});
test("a missing entry file fails fast", async () => {
  await expect(
    startCluster({ n: 1, entry: "src/nope.ts", env: {} }),
  ).rejects.toThrow(/cannot spawn the app: src\/nope\.ts not found/);
});
```

- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement with `Bun.spawn`.** Pick free ports by binding `port: 0` and closing; set `INSTANCE_ID`, `PORT`, `APP_ROLES`, `NODE_ENV=test` plus `env`; readiness polls `/health/live` and accepts only the expected `instanceId` **and** `pid === proc.pid`; capture stdout and stderr into a ring buffer for `logs()`; `stopAll` sends `SIGTERM`, then `SIGKILL` after 5 s. Before spawning, fail fast with `cannot spawn the app: <entry> not found` when the entry file does not exist.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): cluster of real processes with identity checks`.

### Task 6: API client, SQS harness and builders

**Files:**

- Create: `test/support/api-client.ts`, `test/support/sqs-harness.ts`, `test/support/builders.ts`
- Test: `test/support/api-client.test.ts`, `test/integration/sqs-harness.test.ts`

**Interfaces:**

- Consumes: `waitForInfra` (Task 1), echo-style fixture server for the client test.
- Produces: `class ApiClient { constructor(baseUrl: string); createWallet(b: { playerId: string; initialBalance: MoneyProps }): Promise<WalletView>; getWallet(id: string): Promise<WalletView>; submit(body: SubmitBody, opts?: { key?: string }): Promise<{ status: number; body: any; headers: Headers }>; reconcile(walletId: string): Promise<any>; ledger(walletId: string, q?: { cursor?: string; limit?: number }): Promise<any>; getTransaction(id: string): Promise<any>; health(kind: 'live' | 'ready'): Promise<{ status: number; body: any }>; metric(name: string): Promise<number> }` (`metric` sums the series of that name parsed from `/metrics`); the default `Idempotency-Key` is `${providerId}:${externalTransactionId}`.
- `createQueues(prefix: string): Promise<QueueSet>` (`QueueSet = { commands: string; dlq: string; events: string }`, FIFO, DLQ redrive `maxReceiveCount` 50, names `${prefix}-…`); `sendWagerMessage(q: QueueSet, msg: WagerMessage, opts?: { dedupId?: string }): Promise<void>` (group id = `walletId`, dedup id random by default, so the same body can be sent many times); `queueDepth(url: string): Promise<{ visible: number; inFlight: number; delayed: number }>`; `drainEvents(url: string, opts?: { idleMs?: number }): Promise<ReceivedEvent[]>`; `pollForAllEvents(url: string, expectedEventIds: string[], opts?: { timeoutMs?: number }): Promise<ReceivedEvent[]>` (keeps receiving until every expected id was seen, duplicates kept in receive order); `firstDeliveries(events: ReceivedEvent[]): ReceivedEvent[]` (first occurrence of each `eventId`).
- Builders: `uuid(): string` (`Bun.randomUUIDv7()`); `money(amount: string, currency = 'BRL'): MoneyProps`; `wagerBody(o: { wallet: { id: string; playerId: string }; kind: WagerKind; amount: string; providerId?: string; externalId?: string; roundId?: string; reference?: string }): SubmitBody` with defaults `providerId: 'provider-a'`, `gameId: 'fortune-chimp'`, `roundId: 'round-987'`; `range(n: number): number[]`; `groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]>`.

- [ ] **Step 1: Write the failing tests.** `api-client.test.ts`: default key is `provider-a:transaction-123` for that body; an explicit key overrides it; a 503 is returned as data, not thrown. `sqs-harness.test.ts`: `test('two queue sets are isolated')`, `test('the same body can be sent 5 times to a FIFO queue and all 5 arrive')` (distinct dedup ids), `test('queueDepth counts in-flight messages')`.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** `createQueues` retries on `QueueDoesNotExist` for 10 s; `drainEvents` receives until the queue stays empty for `idleMs` and returns bodies parsed as JSON with `eventId`.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): api client, sqs harness and builders`.

### Task 7: Invariant helpers, tested by corrupting data

**Files:**

- Create: `test/support/invariants.ts`, `test/support/db-queries.ts`
- Modify: `test/support/preload.ts` (register the `afterEach` hook)
- Test: `test/integration/invariants.test.ts`, `test/integration/db-queries.test.ts` (one test per helper against the fixture schema)

**Interfaces:**

- Consumes: `SqlClient` (Task 2), `createSuiteDatabase`/`sqlFilesRunner` (Task 3).
- Produces: `assertWalletConsistent(sql: SqlClient, walletId: string): Promise<void>`; `assertSystemConsistent(sql: SqlClient): Promise<void>`; `registerWallet(sql: SqlClient, walletId: string): void`; `assertRegisteredWalletsConsistent(): Promise<void>` (runs and clears the registry; the preload `afterEach` calls it). In `db-queries.ts`: `entries(sql: SqlClient, walletId: string, direction?: 'DEBIT' | 'CREDIT'): Promise<LedgerRow[]>`; `inboxRows(sql: SqlClient, messageId: string): Promise<unknown[]>`; `eventsOfType(sql: SqlClient, eventType: string): Promise<unknown[]>` (from `outbox_messages`); `pendingOutbox(sql: SqlClient): Promise<number>` (rows with `published_at is null and failed_at is null`); `expectedEventIds(sql: SqlClient): Promise<string[]>`.
- The helper reads the tables named in TEST-DESIGN section 3. In this task the tests build a **minimal fixture schema** with those tables (`test/support/fixtures/migrations/002-invariants-schema.sql`); plan 2 replaces it with the real migrations.

- [ ] **Step 1: Write the failing tests.** A clean fixture passes; then one corruption per test must be detected, with an error message naming the rule:

```ts
test.each([
  ["balance differs from the ledger sum", corruptBalance],
  ["balance differs from the last balance_after", corruptLastAfter],
  ["a PROCESSED debit has no ledger entry", deleteEntry],
  ["two entries for the same transaction and wallet", duplicateEntry],
  ["version chain has a hole", deleteMiddleEntry],
  [
    "an entry breaks balance_after = balance_before ± amount",
    corruptArithmetic,
  ],
  ["a REJECTED transaction has a ledger entry", entryForRejected],
  ["balance is negative", negativeBalance],
  ["the total of money is not conserved", moveMoney],
])("detects: %s", async (_name, corrupt) => {
  await seedConsistentWallet(db);
  await corrupt(db);
  await expect(assertSystemConsistent(db.sql)).rejects.toThrow(/invariant/i);
});
test("a wallet opened with 0.00 has no entry and its first entry is version 2", async () => {});
test("a wallet opened with 1000.00 has the OPENING credit at version 1", async () => {});
```

- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** Rules per wallet: `balance == Σ CREDIT − Σ DEBIT`; `balance == balance_after of the last entry` (0 without entries); entries' `wallet_version` consecutive up to `wallets.version` (first is 1 with an OPENING entry, else 2; version 1 with no entries); arithmetic per entry; at most one entry per `(wallet_id, transaction_id)`; a `PROCESSED` transaction that affects balance has exactly one entry; `REJECTED`, `FAILED`, `PENDING_REFERENCE` and `LOSS` have none; no negative balance. System rule: `Σ balances == Σ credits − Σ debits` over all entries.
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(support): ledger and wallet invariants, proven by corruption tests`.

### Task 8: Acceptance specs C-1, C-2 and C-3

**Files:**

- Create: `test/concurrency/c1-same-bet.spec.ts`, `c2-balance-race.spec.ts`, `c3-distinct-wallets.spec.ts`

**Interfaces:**

- Consumes: `startCluster`, `ApiClient`, `createQueues`, `sendWagerMessage`, `wagerBody`, `money`, `needs`, `pollUntil`, `assertWalletConsistent`, `createSuiteDatabase`. The suite setup (shared helper `test/concurrency/_setup.ts`, produced here) starts the infrastructure wait, a suite database, a queue set and a cluster of 3 instances with env from the TEST-DESIGN contract, and exposes `{ apis: ApiClient[]; sql; db; queues; cluster }`. It also produces `openWallet(api: ApiClient, balance: string): Promise<WalletView>` (creates through the API and registers the wallet for the `afterEach` invariant check), `bet(w, amount: string, externalId: string): SubmitBody`, `refundOf(betBody: SubmitBody): SubmitBody` and `rollbackOf(betBody: SubmitBody): SubmitBody`.

- [ ] **Step 1: Write `_setup.ts` and the three spec files.** Key assertions (spec values):

```ts
needs("submit")("C-1 same BET 50 times in parallel debits once", async () => {
  const w = await openWallet(apis[0], "1000.00");
  const body = wagerBody({
    wallet: w,
    kind: "BET",
    amount: "25.00",
    externalId: "transaction-123",
  }); // key provider-a:transaction-123
  const res = await Promise.all(range(50).map((i) => apis[i % 3].submit(body)));
  expect(res.filter((r) => r.status === 201)).toHaveLength(1);
  expect(
    res.filter((r) => r.status === 200 && r.body.idempotentReplay === true),
  ).toHaveLength(49);
  expect(new Set(res.map((r) => r.body.transactionId)).size).toBe(1);
  expect((await apis[2].getWallet(w.id)).balance).toEqual(money("975.00"));
  expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
});
needs("submit", "consumer")(
  "C-1 via SQS: 50 messages with the same messageId produce one effect",
  async () => {
    /* 50 sendWagerMessage with distinct dedup ids → pollUntil queue drained → 1 DEBIT, 1 inbox row, DLQ depth 0 */
  },
);
needs("submit")(
  "C-2 two BET 80.00 on 100.00 BRL: one PROCESSED, one REJECTED, 20.00",
  async () => {
    for (let round = 0; round < 20; round++) {
      const w = await openWallet(apis[0], "100.00");
      const [a, b] = await Promise.all([
        apis[0].submit(bet(w, "80.00", "tx-a")),
        apis[1].submit(bet(w, "80.00", "tx-b")),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 422]);
      expect([a, b].find((r) => r.status === 422)!.body.failureCode).toBe(
        "INSUFFICIENT_FUNDS",
      );
      expect((await apis[2].getWallet(w.id)).balance).toEqual(money("20.00"));
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
      await Promise.all([
        apis[0].submit(bet(w, "80.00", "tx-a")),
        apis[1].submit(bet(w, "80.00", "tx-b")),
      ]); // retries
      expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    }
  },
);
needs("submit")(
  "C-2 equal values: 150 BET of 1.00 on 100.00 give 100 PROCESSED, 50 REJECTED, balance 0.00",
  async () => {},
);
needs("submit")(
  "C-3 20 wallets x 10 operations in parallel end with exact balances",
  async () => {},
);
needs("submit")(
  "C-3 no global lock: a held wallet does not block another",
  async () => {
    const held = await holdRowLock(db.url, "wallets", a.id); // SELECT … FOR NO KEY UPDATE kept open
    const t0 = performance.now();
    for (let i = 0; i < 5; i++)
      expect((await apis[i % 3].submit(bet(b, "1.00", `k${i}`))).status).toBe(
        201,
      );
    expect(performance.now() - t0).toBeLessThan(1500);
    await held.release();
  },
);
```

Every spec ends with `assertWalletConsistent` for the wallets it created (the preload hook also checks).

- [ ] **Step 2: Run `bun test test/concurrency`. Expected: every test reported as skipped (`needs` without `CAPS`).**
- [ ] **Step 3: Run `CAPS=submit,consumer bun test test/concurrency/c1-same-bet.spec.ts`. Expected: FAIL with `cannot spawn the app: src/main.ts not found` (red on purpose: the app does not exist yet).**
- [ ] **Step 4: Commit** `test(spec): concurrency scenarios C-1 to C-3, skipped until capabilities exist`.

### Task 9: Acceptance specs C-4 and C-5

**Files:**

- Create: `test/concurrency/c4-multi-instance.spec.ts`, `c5-crash-after-commit.spec.ts`
- Modify: `test/support/cluster.ts`, `test/support/cluster.test.ts` (add `exited()`)

**Interfaces:**

- Consumes: Task 8's `_setup.ts`; `Instance.kill`, `Instance.restart`; `FAULT_INJECTION=crash_after_commit_before_ack`.

- [ ] **Step 1: Write the specs.**

```ts
needs(
  "submit",
  "consumer",
  "outbox",
  "worker",
  "metrics",
)("C-4 three instances share the work", async () => {
  cluster.assertDistinctProcesses();
  /* mixed load: 300 HTTP BETs + 300 SQS BETs over 30 wallets */
  for (const api of apis)
    expect(await api.metric("wager_transactions_total")).toBeGreaterThan(0);
  /* all wallets consistent; commands queue and DLQ empty */
});
needs("consumer", "fault-hooks")(
  "C-5 worker killed after commit and before ack: one effect, no loss",
  async () => {
    const crashing = await startCluster({
      n: 1,
      entry,
      env: {
        ...env,
        FAULT_INJECTION: "crash_after_commit_before_ack",
        APP_ROLES: "consumer",
      },
    });
    await sendWagerMessage(queues, msg);
    const exit = await pollUntil(() => crashing.instances[0].exited(), {
      timeoutMs: 20000,
      description: "instance dies",
    });
    expect(exit.signalCode).toBe("SIGKILL");
    /* second instance without the fault processes the redelivery as replay */
    await pollUntil(
      async () =>
        (await queueDepth(queues.commands)).visible +
          (await queueDepth(queues.commands)).inFlight ===
        0,
      { timeoutMs: 40000, description: "message deleted" },
    );
    expect(await entries(sql, wallet.id, "DEBIT")).toHaveLength(1);
    expect(await inboxRows(sql, msg.messageId)).toHaveLength(1);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
  },
);
```

`Instance` gains `exited(): Promise<{ exitCode: number | null; signalCode: string | null }> | null` in this task (modify `cluster.ts` and its test: `test('exited() resolves when the process dies on its own')`).

- [ ] **Step 2: Run without `CAPS`. Expected: skipped.** **Step 3: `CAPS=consumer,fault-hooks bun test test/concurrency/c5-crash-after-commit.spec.ts`. Expected: FAIL (no app).**
- [ ] **Step 4: Run `bun test test/support/cluster.test.ts`. Expected: PASS (new `exited()` test).**
- [ ] **Step 5: Commit** `test(spec): C-4 multi-instance and C-5 crash after commit`.

### Task 10: Acceptance spec C-6

**Files:**

- Create: `test/concurrency/c6-two-publishers.spec.ts`

**Interfaces:**

- Consumes: `drainEvents`, `startCluster` with `APP_ROLES=publisher` and `FAULT_INJECTION=crash_after_send_before_mark` on one instance.

- [ ] **Step 1: Write the spec.**

```ts
needs(
  "submit",
  "outbox",
  "fault-hooks",
)(
  "C-6 two publishers on one outbox lose nothing and keep per-wallet order",
  async () => {
    /* 200 BETs over 20 wallets via an HTTP-only instance; two publisher-only instances, one of them SIGKILLed mid-batch */
    const expected = await expectedEventIds(sql); // from outbox_messages
    const received = await pollForAllEvents(queues.events, expected); // dedupe by eventId
    expect(new Set(received.map((e) => e.eventId))).toEqual(new Set(expected));
    for (const [wallet, events] of groupBy(
      firstDeliveries(received),
      (e) => e.aggregateId,
    ))
      expect(events.map((e) => e.data.walletVersion)).toEqual(
        [...events.map((e) => e.data.walletVersion)].sort((a, b) => a - b),
      );
    expect(await pendingOutbox(sql)).toBe(0);
  },
);
needs("outbox")(
  "C-6 nothing is published before the financial commit",
  async () => {
    /* open tx, assert events queue empty (holdsFor 2 s), commit, assert event arrives */
  },
);
```

- [ ] **Step 2: Run without `CAPS`. Expected: skipped. With `CAPS=submit,outbox,fault-hooks`. Expected: FAIL (no app).**
- [ ] **Step 3: Commit** `test(spec): C-6 two publishers on the same outbox`.

### Task 11: Acceptance spec C-7

**Files:**

- Create: `test/concurrency/c7-reference-first.spec.ts`

**Interfaces:**

- Consumes: env `PENDING_BACKOFF_BASE_MS=30000`, `PENDING_POLL_MS=200`, `PENDING_TTL_MS=3000` (second cluster for the expiry test).

- [ ] **Step 1: Write the spec.**

```ts
needs("submit", "worker")(
  "C-7 REFUND before its BET resolves by itself within seconds",
  async () => {
    const refund = await apis[0].submit(
      wagerBody({
        wallet: w,
        kind: "REFUND",
        amount: "25.00",
        externalId: "r-1",
        reference: "bet-1",
      }),
    );
    expect(refund.status).toBe(202); // PENDING_REFERENCE
    expect(
      await eventsOfType(sql, "WagerTransactionPendingReference"),
    ).toHaveLength(1);
    await apis[1].submit(
      wagerBody({
        wallet: w,
        kind: "BET",
        amount: "25.00",
        externalId: "bet-1",
      }),
    );
    await pollUntil(
      async () =>
        (await apis[2].getTransaction(refund.body.transactionId)).status ===
        "PROCESSED",
      { timeoutMs: 8000, description: "wake-up despite 30 s backoff" },
    );
    expect((await apis[0].getWallet(w.id)).balance).toEqual(money("1000.00"));
  },
);
needs("submit", "worker")(
  "C-7 chain delivered backwards resolves link by link",
  async () => {
    /* ROLLBACK → REFUND → BET */
  },
);
needs("submit", "worker")(
  "C-7 no BET until the TTL: REJECTED REFERENCE_NOT_FOUND and a Rejected event",
  async () => {},
);
needs("submit")(
  "C-7 REFUND and ROLLBACK of the same BET in parallel: exactly one PROCESSED",
  async () => {
    const [r, b] = await Promise.all([
      apis[0].submit(refundOf(bet)),
      apis[1].submit(rollbackOf(bet)),
    ]);
    expect(
      [r.status, b.status].filter((s) => s === 200 || s === 201),
    ).toHaveLength(1);
    expect([r, b].find((x) => x.status === 422)!.body.failureCode).toBe(
      "ALREADY_REVERSED",
    );
  },
);
needs("submit")(
  "C-7 BET, REFUND, ROLLBACK(BET) is 422 and the balance is untouched",
  async () => {},
);
needs("submit")("C-7 ROLLBACK of a REFUND debits", async () => {
  /* BET 25 → REFUND → ROLLBACK(REFUND): balance 975.00 */
});
```

- [ ] **Step 2: Run without `CAPS`. Expected: skipped. With `CAPS=submit,worker`. Expected: FAIL (no app).**
- [ ] **Step 3: Commit** `test(spec): C-7 references delivered out of order`.

### Task 12: Acceptance spec C-8

**Files:**

- Create: `test/concurrency/c8-restart.spec.ts`, `test/support/outcome-ledger.ts`

**Interfaces:**

- Produces: `class OutcomeLedger { record(r: { key: string; walletId: string; kind: string; refKind?: string; amount: string; status: number; transactionId?: string; replay?: boolean }): void; expectedBalances(initial: Map<string, string>): Map<string, string> }` — the test's own record of what the system promised. Counts one effect per distinct `transactionId` with status 200/201 and `idempotentReplay !== true`.

- [ ] **Step 1: Write `OutcomeLedger` with tests** (`test/support/outcome-ledger.test.ts`): `test('replays do not add an effect')`, `test('REJECTED and 202 add no effect')`, `test('expected balances follow BET debit, WIN credit, REFUND credit')`. Run: FAIL, implement, PASS.
- [ ] **Step 2: Write the spec.**

```ts
needs(
  "submit",
  "consumer",
  "outbox",
  "worker",
)("C-8 restart under load ends consistent", async () => {
  /* continuous HTTP + SQS load over 30 wallets for 20 s; SIGKILL instance 1, restart; later SIGTERM all, expect exit 0, restart all */
  /* after load stops: pollUntil quiescent (commands queue empty, outbox pending 0) */
  for (const [id, expected] of outcomes.expectedBalances(initial))
    expect((await api.getWallet(id)).balance.amount).toBe(expected);
  await assertSystemConsistent(sql);
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
  /* replay of 20 old requests after restarting everything returns the stored state, not a new effect */
});
```

- [ ] **Step 3: Run without `CAPS`. Expected: skipped; `bun test test/support/outcome-ledger.test.ts`. Expected: PASS.**
- [ ] **Step 4: Commit** `test(spec): C-8 restart consistency and outcome ledger`.

### Task 13: Outage and chaos specs X-1 to X-8

**Files:**

- Create: the eight files in `test/chaos/` listed in File Structure.

**Interfaces:**

- Consumes: `startTcpProxy` (app's `DATABASE_URL` and SQS endpoint point at proxies), `startCluster`, tuned env (`STATEMENT_TIMEOUT_MS=2000`, `HANDLER_TIMEOUT_MS=3000`, `BREAKER_COOLDOWN_MIN_MS=200`, `BREAKER_COOLDOWN_MAX_MS=800`, `SQS_VISIBILITY_TIMEOUT_S=5`, `RECOVERY_GRACE_MS=3000`).

- [ ] **Step 1: Write the specs (assertions are the TEST-DESIGN section 7 list).** Excerpt for X-1 and X-2:

```ts
needs(
  "submit",
  "consumer",
  "health",
  "metrics",
)(
  "X-1 PG dropped: 503 with Retry-After, breaker opens, zero DLQ, exact recovery",
  async () => {
    /* 20 BETs of 1.00 on 100.00 with 15 ms latency, drop in the middle */
    pgProxy.setMode("drop");
    const r = await apis[0].submit(bet(w, "1.00", "during"));
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
    await pollUntil(
      async () => (await apis[0].metric("circuit_breaker_open")) === 1,
      { timeoutMs: 15000, description: "breaker opens" },
    );
    await holdsFor(
      async () => {
        expect((await queueDepth(queues.dlq)).visible).toBe(0);
        expect((await apis[0].health("live")).status).toBe(200);
      },
      { durationMs: 3000 },
    );
    pgProxy.setMode("forward");
    /* all 20 processed exactly once: balance 80.00, 20 debits; no app restart */
  },
);
needs(
  "submit",
  "consumer",
  "metrics",
)(
  "X-2 PG frozen (blackhole): 503 within the statement timeout, breaker opens, no DLQ",
  async () => {
    pgProxy.setMode(
      "blackhole",
    ); /* expect 503 in < 8000 ms; circuit_breaker_open == 1; DLQ 0; after forward, everything processed */
  },
);
needs("pool")("X-5 killed backends do not leak pool slots", async () => {
  /* pool max 2, 6 pg_terminate_backend mid-transaction, pool serves again in 3 s; idle backend killed: process stays alive */
});
```

X-8 runs **now** against the emulator, no capability: `test('emulator semantics match the pinned image')` records and asserts today's behavior for FIFO group blocking and for a 129-character `MessageGroupId`, so a changed image fails loudly.

- [ ] **Step 2: Run `bun test test/chaos/x8-emulator-sentinel.spec.ts`. Expected: first run FAIL while the observed behavior is recorded as the asserted values; update the expectations to the observed values and re-run: PASS.**
- [ ] **Step 3: Run `bun test test/chaos`. Expected: X-8 passes, the rest skipped.**
- [ ] **Step 4: Commit** `test(spec): outage and chaos scenarios X-1 to X-8`.

### Task 14: Meta tests

**Files:**

- Create: `test/meta/no-mocks.test.ts`, `test/meta/capabilities.test.ts`

- [ ] **Step 1: Write the tests.**

```ts
test("integration, concurrency and chaos tests never mock pg or the SQS client", async () => {
  /* scan test/integration, test/concurrency, test/chaos for mock( / spyOn( / jest. on 'pg' and '@aws-sdk/client-sqs'; allowlist: test/integration/outbox-batch-adapter.test.ts */
});
test("every needs() call names a known capability", () => {
  /* parse source files */
});
test("with CAPS=all no test is skipped", () => {
  /* only enforced when process.env.CAPS === 'all' */
});
test("every declared fault point has a spec that triggers it", () => {
  /* FAULT_POINTS vs spec files */
});
```

- [ ] **Step 2: Run `bun test test/meta`. Expected: FAIL first (modules missing), then PASS after implementing the scans.**
- [ ] **Step 3: Commit** `test(meta): no mocks of pg and sqs, capability and fault-hook coverage`.

### Task 15: Load primitives (histogram, loops, outcome classification)

**Files:**

- Create: `test/load/lib/histogram.ts`, `loops.ts`, `outcome.ts`
- Test: `test/load/lib/histogram.test.ts`, `loops.test.ts`, `outcome.test.ts`

**Interfaces:**

- Produces: `class Histogram { record(ms: number): void; get count(): number; get max(): number; percentile(p: number): number; merge(o: Histogram): void }` (exact nearest-rank percentiles: the `ceil(p/100 × n)`-th smallest; `NaN` when empty); `runOpenLoop(o: { ratePerSec: number; durationMs: number; send: (intendedAtMs: number) => Promise<void>; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<{ sent: number; maxScheduleLagMs: number }>` (never awaits one send before launching the next); `runClosedLoop(o: { concurrency: number; durationMs: number; send: () => Promise<void>; now?; sleep? }): Promise<{ sent: number }>`; `type Outcome = { kind: 'ok'|'business'|'conflict'|'backpressure'|'error'; status: number; transactionId?: string; replay?: boolean }`; `classify(status: number, body: unknown): Outcome` (2xx ok; 422 business; 409 conflict; 503 backpressure; anything else, including 500, error).

- [ ] **Step 1: Write the failing tests.**

```ts
test("percentiles of 1..100 are exact", () => {
  expect([h.percentile(50), h.percentile(95), h.percentile(99)]).toEqual([
    50, 95, 99,
  ]);
});
test("empty histogram", () => {
  expect(new Histogram().percentile(99)).toBeNaN();
});
test("single sample", () => {
  /* every percentile equals the sample */
});
test("open loop launches at the planned rate and does not wait for slow sends", async () => {
  /* fake clock: 100/s for 1 s → 100 sends, intendedAt spaced 10 ms, with a send that never resolves */
});
test("open loop reports the stall, closed loop does not", async () => {
  /* stub stalls the first 500 ms: open p99 ≥ 400 ms, closed p99 < 100 ms */
});
test("classify maps 201/200→ok, 422→business, 409→conflict, 503→backpressure, 500→error", () => {});
test("replay flag comes from body.idempotentReplay", () => {});
```

- [ ] **Step 2: Run `bun test test/load/lib`. Expected: FAIL.**
- [ ] **Step 3: Implement.** The histogram stores samples in a growable `Float64Array` and sorts lazily. The open loop computes `intendedAt = start + i × 1000/rate`, sleeps until it, launches `send(intendedAt)` without awaiting, and tracks the largest launch delay.
- [ ] **Step 4: Run. Expected: PASS.** **Step 5: Commit** `test(load): histogram, open and closed loops, outcome classification`.

### Task 16: Stub server, effect recorder and the first scenarios

**Files:**

- Create: `test/load/stub-server.ts`, `lib/recorder.ts`, `lib/scenarios/many-wallets.ts`, `hot-wallet.ts`, `duplicate-burst.ts`, `mixed.ts`, `lib/phases.ts`
- Test: `test/load/stub-server.test.ts`, `lib/phases.test.ts`

**Interfaces:**

- Consumes: Task 15 primitives, `ApiClient` (Task 6), `OutcomeLedger` (Task 12).
- Produces: `startStubServer(o?: { latencyMs?: number | (() => number); stallFirstMs?: number; failRate?: number }): Promise<{ baseUrl: string; close(): Promise<void>; walletBalances(): Map<string, string> }>` implementing `POST /wallets`, `POST /wagering/transactions` (idempotent in memory, 422 on insufficient funds), `GET /wallets/:id`, `GET /metrics` (valid text with the contract's names). `interface Scenario { name: string; mode: 'open' | 'closed'; setup(ctx: LoadContext): Promise<void>; next(ctx: LoadContext): { body: SubmitBody; key?: string; expectConflict?: boolean } }`; `interface LoadContext { apis: ApiClient[]; rng: () => number; outcomes: OutcomeLedger; wallets: { id: string; playerId: string }[] }`; `runPhase(o: { scenario: Scenario; ctx: LoadContext; warmupMs: number; steadyMs: number; cooldownMs: number; load: { mode: 'open'; ratePerSec: number } | { mode: 'closed'; concurrency: number } }): Promise<PhaseResult>`; `PhaseResult = { name; mode; durationMs; requests; byKind: Record<Outcome['kind'], number>; throughputOk: number; p50; p95; p99; p999; max; errorRate }` (warm-up and cool-down samples are discarded).
- Scenarios: `many-wallets` (200 wallets; 60% BET, 25% WIN, 10% LOSS, 5% reversal of an own BET), `hot-wallet` (all traffic to one wallet; variant 90%), `duplicate-burst` (bursts of 50 and 200 identical requests per second on many keys and on one hot key), `mixed` (10% replays, 5% same key with a different payload, `expectConflict: true`).

- [ ] **Step 1: Write the failing tests.** `stub-server.test.ts`: `test('replays the same key as idempotentReplay:true')`, `test('a stall on the first 500 ms delays every response until then')`. `phases.test.ts` against the stub: `test('throughput and percentiles are computed from the steady window only')`, `test('409 is counted as conflict only when the scenario expected it, otherwise as error')`, `test('no ok responses does not divide by zero')` (stub with `failRate: 1`: `errorRate` 1, `throughputOk` 0, percentiles `NaN`), `test('duplicate-burst records one effect per key')`.
- [ ] **Step 2: Run. Expected: FAIL.**
- [ ] **Step 3: Implement.** The stub keeps balances in memory as integers of cents; the recorder (inside `OutcomeLedger`) is fed by `runPhase`.
- [ ] **Step 4: Run. Expected: PASS.** **Step 5: Commit** `test(load): stub server, phases and the four main scenarios`.

### Task 17: Reconciliation, environment capture and metrics scraping

**Files:**

- Create: `test/load/lib/reconcile.ts`, `env-capture.ts`, `scrape.ts`
- Test: `test/load/lib/reconcile.test.ts`, `env-capture.test.ts`, `scrape.test.ts`

**Interfaces:**

- Consumes: `OutcomeLedger`, `SqlClient`, the invariant fixture schema (Task 7) for the reconcile test.
- Produces: `reconcileRun(sql: SqlClient, outcomes: OutcomeLedger, initial: Map<string, string>): Promise<{ ok: boolean; wallets: number; divergences: { rule: string; walletId?: string; detail: string }[] }>` — rules: DB balance equals `initial + Σ effects`; ledger sum equals balance; no `(provider_id, idempotency_key)` with two transactions; money conserved; `assertSystemConsistent` passes. `captureEnvironment(o: { sql: SqlClient; instances: number; extra?: Record<string, string> }): Promise<EnvironmentInfo>` (CPU model and cores, memory, OS, Bun, Docker, `select version()`, `fsync`, `synchronous_commit`, `shared_buffers`, `max_connections`, git SHA). `class MetricsScraper { constructor(urls: string[], intervalMs: number); start(): void; stop(): Promise<MetricSeries> }` parsing Prometheus text for the names in the contract; `MetricSeries.max(name)`, `.last(name)`, `.histogramQuantile(name, q)`.

- [ ] **Step 1: Write the failing tests.**

```ts
test("reconcileRun passes on a consistent fixture", async () => {});
test.each([
  ["a duplicated effect", dupEffect],
  ["a lost effect", lostEffect],
  ["a wrong balance", wrongBalance],
  ["two transactions for one key", twoForKey],
])("reconcileRun detects %s", async (_n, corrupt) => {
  /* ok === false and the divergence names the rule */
});
test("replays are not counted as effects in the expected balance", async () => {});
test("captureEnvironment reports fsync and synchronous_commit", async () => {});
test("scraper parses counters, gauges and histogram quantiles from Prometheus text", () => {});
```

- [ ] **Step 2: Run. Expected: FAIL.** **Step 3: Implement.** **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `test(load): reconciliation against the client record, environment capture and scraping`.

### Task 18: Infrastructure scenarios L-5 to L-8

**Files:**

- Create: `test/load/lib/scenarios/sqs-path.ts`, `outbox-lag.ts`, `sqs-outage.ts`, `pg-pause.ts`
- Test: `test/load/lib/scenarios/infra-scenarios.test.ts`

**Interfaces:**

- Consumes: `startTcpProxy`, `createQueues`, `sendWagerMessage`, `queueDepth`, `MetricsScraper`, `runPhase`.
- Produces: `runSqsPath(o: { queues: QueueSet; messages: number; sql: SqlClient }): Promise<{ drainMs: number; msgPerSec: number; dlq: number }>`; `runOutboxLag(o: { scraper: MetricsScraper; publishers: number }): Promise<{ maxLagS: number; drainMs: number; eventsPerSec: number }>`; `runSqsOutage(o: { sqsProxy: TcpProxy; cutMs: number; phase: () => Promise<PhaseResult> }): Promise<{ phase: PhaseResult; backlogPeak: number; recoveryMs: number }>`; `runPgPause(o: { pgProxy: TcpProxy; pauseMs: number; phase: () => Promise<PhaseResult> }): Promise<{ phase: PhaseResult; backpressure: number; otherErrors: number; recoveryMs: number }>`.
- These scenarios run only with the real app (capabilities `consumer`, `outbox`, `metrics`); the test here uses the stub server and the proxy to verify the **orchestration**, not the app.

- [ ] **Step 1: Write the failing orchestration tests.** `test('sqs outage: the proxy is dropped for cutMs and restored, recoveryMs is measured from the restore')`, `test('pg pause counts 503 as backpressure and anything else 5xx as error')`, `test('outbox lag is the maximum of the scraped series')`. Plus `needs('consumer','submit')('sqs path drains 3000 messages with an empty DLQ', …)` for the real app, skipped for now.
- [ ] **Step 2: Run. Expected: orchestration tests FAIL, then PASS after implementing; the real-app test skipped.**
- [ ] **Step 3: Commit** `test(load): sqs path, outbox lag, sqs outage and pg pause scenarios`.

### Task 19: Report, CLI and the smoke profile

**Files:**

- Create: `test/load/lib/report.ts`, `test/load/run-load.ts`, `docs/LOAD-TEST.template.md`
- Modify: `package.json` (`"test:load": "bun run test/load/run-load.ts"`)
- Test: `test/load/lib/report.test.ts`, `test/load/run-load.smoke.test.ts`

**Interfaces:**

- Consumes: everything from Tasks 15 to 18.
- Produces: `renderReport(r: LoadResult): string` (Markdown) and a JSON twin written to `load-results/<timestamp>.json`; `type LoadResult = { startedAt: string; profile: 'smoke' | 'full'; env: EnvironmentInfo; method: string; phases: PhaseResult[]; infra: { sqsPath?; outbox?; sqsOutage?; pgPause? }; reconciliation: Awaited<ReturnType<typeof reconcileRun>>; ok: boolean }`; `runLoad(cfg: { profile: 'smoke' | 'full'; baseUrls: string[]; databaseUrl: string; outPath: string; stub?: boolean }): Promise<LoadResult>`. CLI flags `--profile smoke|full`, `--stub` (drives the stub server, used by the smoke test), `--out docs/LOAD-TEST.md`. Exit code 1 when `reconciliation.ok` is false or any phase has `errorRate > 0`.
- The report always contains: environment, methodology (open or closed loop per phase, durations, warm-up and cool-down), one table per phase (throughput, p50, p95, p99, p99.9, max, error rate, 503, 422, lock conflicts, max outbox lag), the reconciliation result, and the fixed section **"O que não se pode concluir"** (generator and system on one machine over loopback; LocalStack is not real SQS; short duration; closed loop where marked; peaks are samples; the HTTP ack does not measure the consumer; no comparison with other hardware; PG durability settings as captured).

- [ ] **Step 1: Write the failing tests.**

```ts
test("report contains every required section and the fixed limitations section", () => {
  /* headings present, numbers formatted, NaN rendered as n/a */
});
test("report marks the run invalid when reconciliation fails", () => {});
test("smoke profile against the stub finishes in 60 s and exits 0", async () => {
  /* spawn `bun run test:load -- --profile smoke --stub` */
});
test("smoke profile exits 1 when the stub is told to duplicate an effect", async () => {
  /* --stub-corrupt */
});
```

- [ ] **Step 2: Run. Expected: FAIL.** **Step 3: Implement `renderReport`, `runLoad` and the CLI; the `smoke` profile runs 5 s phases for L-1 to L-4 only.**
- [ ] **Step 4: Run `bun test test/load && bun run test:load -- --profile smoke --stub`. Expected: tests PASS, the CLI prints the report path and exits 0.**
- [ ] **Step 5: Commit** `feat(load): report, CLI and smoke profile; bun run test:load`.

---

## Self-review (run once, fixed inline)

- **Spec coverage:** TEST-DESIGN section 3 (infra, cluster, proxy, contract) → Tasks 1 to 7; section 6 (C-1 to C-8) → Tasks 8 to 12; section 7 (X-1 to X-8) → Task 13; section 8 (A-2, capabilities, fault-point coverage) → Task 14; section 9 (load) → Tasks 15 to 19; I-x, U-x, A-1, A-3 to A-8 are explicitly out of scope and owned by plans 2 to 8. The mandatory §8 scenario values appear in Task 8.
- **Step scan:** every code step names its signature and file; test steps carry names and spec values; no step says "handle edge cases".
- **Type consistency:** `SqlClient` (Task 2) is used by Tasks 3, 7, 17; `Instance.exited()` is added in Task 9 and used by Task 9 only; `OutcomeLedger` (Task 12) is consumed by Tasks 16 and 17; `PhaseResult` (Task 16) is consumed by Tasks 18 and 19; `QueueSet` (Task 6) by Tasks 8 to 13 and 18.
- **Review Focus:** each of the five lines names the task and test that pin it.
- **Proportion:** the plan carries decisions, signatures and assertions, not bodies; it is a little over one and a half times the length of TEST-DESIGN.
