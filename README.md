# Distributed Wagering Processor

A wallet service for game providers. It takes transactions (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) by HTTP and by an SQS FIFO queue, applies each one to its wallet exactly once, keeps an append-only ledger, and publishes what happened through a transactional outbox. It is correct with any number of instances: nothing it guarantees lives in the memory of a process.

It is a solution to the Jungle Gaming backend challenge, whose statement is `docs/CHALLENGE.md`. This file is the guide to install it, start it, check it and test it. Why it is built the way it is, is in the documents listed at the end.

Stack: Bun 1.4, TypeScript (strict), NestJS, PostgreSQL 19, MikroORM 6, SQS (LocalStack), Docker Compose.

## What was measured

The load test is part of the repository: `bun run test:load` against three processes of this machine, and `bun run test:load:containers` with everything in containers. The report in `docs/LOAD-TEST.md` is of the first: eleven phases of load, the queue cut and the database paused while requests arrive, and at the end the database compared with what every client was answered.

| What | Result |
|---|---|
| Correctness under load | 1 512 wallets compared with the answers their clients got: none differed. 764 requests ended in a 503 or a cut connection; sent again with the same key, each was applied once |
| Many wallets, closed loop | 740, 804 and 787 requests a second with 8, 32 and 128 users; p99 of 25, 132 and 488 ms |
| Many wallets, open loop | at 482 requests a second, p50 21 ms and p99 1 047 ms; at 643, p50 612 ms and p99 1 780 ms, which is more than it serves without a queue |
| One hot wallet | 255 requests a second, p99 158 ms |
| Commands through the queue | 3 000 messages applied in 21.7 s |

These are the numbers of one laptop at commit `4847834`: three instances, the generator on the same machine, an emulated queue, `fsync` off. The statement sets no target for them. The report says how each was measured and what none of them shows.

Two changes were made after that report, both so that a financial transaction goes to the database fewer times:

- **The events of an operation are written together.** Its two events go in one `INSERT`, and the publisher marks several delivered calls with one statement (`docs/adr/0012-batched-writes-and-database-admission.md`).
- **The final writes of an applied transaction are one statement.** The final state of the transaction, the ledger entry, the wallet, the two events and the wake-up of what waited for it go to the database in one call: a new bet makes seven calls to the driver where it made eleven. Every write still has the number of rows it must touch checked before the commit (`docs/adr/0013-grouped-financial-finalization.md`).

Measured with one instance that only serves HTTP, the second change took the median from 1 546 to 1 682 requests a second (two runs of 30 s of each: enough to see the seven calls, not to fix the size of the gain). The first came with a bound on what may wait for the database: at 800 requests a second in open loop the p99 of the accepted requests went from 5.3 s to 272 ms, and 1 401 requests in 45 s were answered 503 `SERVICE_BUSY` instead of waiting. Neither change is shown to raise what three instances serve at their peak. `docs/PERFORMANCE-BATCHING.md` has the tables, the variants that were rejected and the limits of the measurement.

## Install and run

### 1. What you need

- **Docker with Compose**: Docker Desktop on macOS and Windows, Docker Engine with the compose plugin on Linux. The service, PostgreSQL and the queue emulator all run in containers.
- **Bun 1.4**, only for the tests and the scripts of this repository. The service itself needs nothing installed: it runs in its image.
- The ports 8080 to 8099 and 4566 free on the machine, or others set in step 2.

### 2. Set the two passwords

```sh
cp .env.example .env        # .env is not committed
```

`.env` holds the password of the owner of the database, who runs the migrations and nothing else, and the password of `wagering_app`, the role the service connects as. The values of the example are good for a local machine. The same file takes `APP_PORTS` (a range, `8080-8099` when it is not set) and `LOCALSTACK_PORT` (4566) for a machine where those ports are taken.

### 3. Start the stack

```sh
docker compose up -d --build --scale app=3 --wait      # Postgres, LocalStack with its queues, the migrations, three replicas
docker compose ps                                      # each replica has a port of its own, from 8080 up
```

That builds the image of the service and starts PostgreSQL 19 and LocalStack with its three queues, then the migrations, then three replicas of the service. The migrations run once, as the owner of the database, before any replica starts; the replicas connect as `wagering_app`, a role that cannot change the ledger. `--wait` returns when every container is healthy. Starting the stack again migrates nothing.

### 4. Check that it is up

```sh
curl -s localhost:8080/health/live       # 200 {"status":"ok","instanceId":"...","pid":...}: the process is alive
curl -s localhost:8080/health/ready      # 200 when PostgreSQL, the queues and the circuit breaker are well; 503 with the checks when not
```

The whole check in one command:

```sh
bun install
bun scripts/compose-smoke.ts
```

`bun scripts/compose-smoke.ts` starts the stack from nothing in a project of its own, on ports it finds free, so it does not touch the one of step 3. It checks that the three replicas behave as one service (one bet sent to the three at once is applied once, a command from the queue is applied, the events reach the events queue) and removes everything.

### 5. Stop it

```sh
docker compose down         # stops it and keeps the data
docker compose down -v      # stops it and throws the data away
```

### If it does not start

- **A port is taken.** Set `APP_PORTS` or `LOCALSTACK_PORT` in `.env` and start again.
- **The password of `wagering_app` was changed after the first start.** The role gets its password when the migration that creates it runs. Change it with `ALTER ROLE wagering_app PASSWORD '...'` as the owner, or throw the data away with `docker compose down -v`.
- **PostgreSQL refuses its data directory.** The database is PostgreSQL 19. A volume left by an earlier version of this stack, which ran PostgreSQL 16, stops it from starting: from 18 on the image keeps its data in a directory of its own major and refuses the files of another. `docker compose down -v` removes that volume, with what it holds.

## The API

Every example assumes a replica on port 8080. A submitted transaction carries an `Idempotency-Key`; sending it again returns the stored result and changes nothing. Opening a wallet takes no key: a second wallet for the same player and currency is refused.

```sh
# a wallet with 1000.00 BRL
curl -s -X POST localhost:8080/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0193b2c4-7d1e-7c3a-9f00-000000000001","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
# 201 {"id":"<walletId>","playerId":"0193b2c4-...","balance":{"amount":"1000.00","currency":"BRL"},"version":1}

# a bet of 25.00
curl -s -X POST localhost:8080/wagering/transactions -H 'content-type: application/json' \
  -H 'idempotency-key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0193b2c4-7d1e-7c3a-9f00-000000000001",
       "walletId":"<walletId>","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# 201 {"transactionId":"<id>","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}
# the same request again: 200, the same body with "idempotentReplay":true
```

| Request | What it answers |
|---|---|
| `POST /wallets` | 201 with the wallet; 409 `WALLET_ALREADY_EXISTS` for the same player and currency |
| `GET /wallets/:id` | the wallet: id, player, balance, version |
| `GET /wallets/:id/ledger?limit=50&cursor=...` | the entries of the wallet, newest first, 1 to 200 a page, with `nextCursor` while there is more |
| `POST /wagering/transactions` | 201 `PROCESSED` (200 on a replay); 422 `REJECTED` with a `failureCode`; 202 `PENDING_REFERENCE` when what it refers to has not arrived; 409 on a conflicting key or external id |
| `GET /wagering/transactions/:id` | a transaction by its id |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | a transaction by the id its provider gave it |
| `POST /wallets/:id/reconciliation` | recomputes the wallet from its ledger: `storedBalance`, `calculatedBalance`, `difference`, `consistent`, `checkedEntries`; it never repairs |
| `GET /health/live` | 200 with the instance id; depends on nothing |
| `GET /health/ready` | 200, or 503 with the checks (PostgreSQL, the breaker, the queues of the roles the instance plays) |
| `GET /metrics` | Prometheus metrics of the instance |

An error is `application/problem+json` with a stable `errorCode`, the `correlationId` and `retryable`; a 503 carries `Retry-After`. The codes are listed in `docs/ARCHITECTURE.md`.

A command sent to the queue is the same body inside an envelope, with the idempotency key in `data`:

```json
{"messageId":"msg-1","type":"WagerTransactionRequested","occurredAt":"2026-01-01T00:00:00.000Z",
 "data":{"idempotencyKey":"provider-a:transaction-124","providerId":"provider-a","externalTransactionId":"transaction-124", "...":"the fields of the HTTP body"}}
```

The queues are `wager-transactions.fifo` (commands, with `MessageGroupId` set to the wallet id), `wager-transactions-dlq.fifo` and `wager-events.fifo` (`docker/localstack/init-queues.sh` creates them).

Authentication is not implemented: the service is to be run behind something that authenticates (`docs/adr/0010-auth-port.md`).

## Run the tests

The tests run against a real PostgreSQL and a real SQS emulator, in containers of their own (other ports than the stack above, so both can be up).

```sh
bun install
bun run infra:up        # Postgres on 55432 and LocalStack on 14566 (docker-compose.test.yml)
bun run test            # the whole suite, in its two stages
bun run infra:down      # removes the test containers and their data
```

| Command | What it runs |
|---|---|
| `bun run test` | everything: `bun test`, and then `bun run test:inproc` |
| `bun run test:inproc` | the files named `*.inproc.ts`, in a process of their own (see below) |
| `bun run test:all` | the whole suite with every capability on, and a verdict that fails on one skipped test as on one failed |
| `bun run test:unit` | the tests of the test tools and of the load tool |
| `bun run test:integration` | `test/integration`: schema, use case, HTTP, consumer, outbox, worker |
| `bun run test:concurrency` | `test/concurrency`: the eight scenarios of the challenge, against three processes |
| `bun run test:chaos` | `test/chaos`: PostgreSQL and SQS cut, frozen and brought back, the pool, shutdown |
| `bun run test:load` | the load test against three processes of this machine (`-- --profile smoke` for a short one), with TCP proxies in front of PostgreSQL and SQS |
| `bun run test:load:containers` | the load test with the service, PostgreSQL, the queue and the generator in containers on one Docker network (`docker-compose.load.yml`); it writes `docs/LOAD-TEST.md` |
| `bun run test:mutation` | says that no mutation catalog exists for the application, and exits 1 |
| `bun run mutate` | the mutation runner (`bun run mutate <catalog.json> <test paths>`); the only catalog is the one of the test tools |
| `bun run typecheck` | `tsc --noEmit`, strict |
| `bun run check:domain` | the domain imports no framework, ORM, driver or SDK |
| `bun run migrate` | the migration runner: `bun run migrate up`, `bun run migrate down [n\|all]`, with the owner's `DATABASE_URL` |
| `bun run infra:up`, `bun run infra:down` | the containers the tests need |

Three things to know:

- **`bun test` alone is not the whole suite.** The three files named `*.inproc.ts` start a queue consumer inside the test process. After one has run, that process no longer reuses its HTTP connections (observed with Bun 1.3.5; the cause was not found), and the tests that open many connections later run out of local ports. So those files run in a process of their own: `bun run test` does both stages.
- **Capabilities.** A test names what it needs of the service (`needs('consumer', 'outbox')`), and `CAPS` in `.env.test` says what exists; `CAPS=all` is the state of the repository. A test whose capability is off is skipped and counted, never passed empty, which is how the suite was written before the service and switched on as it was built.
- **A burst against one local process.** On macOS a process refuses or resets connections when more than about 128 are opened at the same instant (the accept queue of the kernel). A client that does that to a single local replica sees `ECONNRESET` or a refused connection while the replica is alive and logged nothing.

Every wallet a spec opens is checked when the spec ends, whatever the spec was about: the balance is the sum of its ledger and the versions have no gap (`test/support/preload.ts`).

## Run the load test

```sh
bun run test:load -- --profile smoke      # a short run against three processes of this machine
bun run test:load                         # the full profile: eleven phases, about twenty minutes
bun run test:load:containers              # the full profile with the service, PostgreSQL, the queue and the generator in containers
```

Each writes its report to `docs/LOAD-TEST.md` (`--out` names another file) and keeps the raw results in `load-results/`. A run whose reconciliation finds a wallet that differs from what its client was answered is invalid, and its report says so.

`bun run test:load:containers` builds the image of the service and the image of the generator, starts everything as a compose project of its own (`wagering-load`), runs the load inside its network and removes it. On macOS and Windows Docker runs in a virtual machine, and a process of the host that talks to a container pays for that path on every statement, more than the database costs: a run with the service on the host measures mostly that. The generator is given the socket of Docker (the control of every container of the machine) to take the queue off the network and to pause PostgreSQL in the two outage phases; nothing of that file is for production. A load run keeps a Mac awake while it lasts (`caffeinate`), because a laptop on battery sleeps in the middle of twenty unattended minutes; a run that was stopped all the same (a closed lid) is reported as invalid, with for how long.

One load at a time on a machine, and no test suite while it runs: each would be measured in the other.

## Configuration

Everything is an environment variable, read and checked once at the start: a wrong value stops the boot with a message that names the variable. The defaults are the values the service ships with.

<!-- env:start -->
| Variable | Default | What it is |
|---|---|---|
| `NODE_ENV` | required | `development`, `test` or `production` |
| `DATABASE_URL` | required | the PostgreSQL URL of the runtime role (`wagering_app`), never of the owner |
| `APP_ROLES` | `http,consumer,publisher,worker` | the roles this instance plays |
| `PORT` | 3000 | the HTTP port |
| `INSTANCE_ID` | the host name | the name of the instance in its logs and in `/health/live` |
| `SQS_COMMAND_QUEUE_URL` | required by `consumer` | the FIFO queue of commands |
| `SQS_DLQ_URL` | required by `consumer` | the dead letter queue of the commands |
| `SQS_EVENTS_QUEUE_URL` | required by `publisher` | the FIFO queue of events; it must not be the commands queue |
| `AWS_ENDPOINT_URL` | none (AWS) | the SQS endpoint, for an emulator |
| `AWS_REGION` | `us-east-1` | the region of the queues |
| `LOG_LEVEL` | `info` | one of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |
| `FAULT_INJECTION` | none | a failure hook for the tests; the boot refuses it unless `NODE_ENV` is `test` |
| `PENDING_TTL_MS` | 3600000 | how long a transaction waits for its reference before it is rejected |
| `PENDING_BACKOFF_BASE_MS` | 1000 | the first wait between two looks at a waiting transaction; it doubles with each look |
| `PENDING_BACKOFF_CAP_MS` | 300000 | the longest wait between two looks |
| `PENDING_POLL_MS` | 1000 | how often the worker asks for the waiting transactions that are due |
| `RECOVERY_GRACE_MS` | 600000 | what a deadline gets, at least, after the database was out |
| `OUTBOX_LEASE_MS` | 30000 | how long a publisher holds the events it claimed |
| `OUTBOX_POLL_MS` | 200 | how often an idle publisher looks for events |
| `SQS_VISIBILITY_TIMEOUT_S` | 30 | the visibility timeout a message gets when its turn to be handled comes |
| `SQS_LONG_POLL_S` | 20 | how long a receive waits for messages (never more than half the shutdown grace) |
| `HANDLER_TIMEOUT_MS` | 15000 | the time a message has to be handled before it is given back |
| `BREAKER_COOLDOWN_MIN_MS` | 1000 | the first wait before the breaker probes the database; it doubles with each failed probe |
| `BREAKER_COOLDOWN_MAX_MS` | 30000 | the longest wait between two probes |
| `LOCK_TIMEOUT_MS` | 2000 | how long a transaction waits for a row lock (then 503 `LOCK_TIMEOUT`) |
| `STATEMENT_TIMEOUT_MS` | 5000 | the time limit of one statement, on the server |
| `IDLE_IN_TRANSACTION_TIMEOUT_MS` | 15000 | how long the server keeps a transaction that says nothing |
| `DB_POOL_MAX` | 10 | connections of one instance |
| `DB_ACQUIRE_TIMEOUT_MS` | 3000 | how long a request waits for a connection of the pool (then 503 `DEPENDENCY_UNAVAILABLE`) |
| `DB_QUEUE_MAX` | 64 | operations that may wait for the main database pool in one instance |
| `DB_QUEUE_WAIT_MS` | 100 | maximum wait before entering the main database pool (then 503 SERVICE_BUSY; does not open the breaker) |
| `OUTBOX_DB_POOL_MAX` | 3 | connections the publisher of one instance has of its own, apart from the pool of the requests |
| `WALLET_MAX_IN_FLIGHT` | 1 | transactions of one wallet that run at the same time in one instance |
| `WALLET_MAX_QUEUE` | 200 | requests of one wallet that may wait their turn in one instance |
| `WALLET_MAX_WAIT_MS` | 5000 | how long a request waits its turn (then 503 `WALLET_BUSY`) |
| `MESSAGE_MAX_FAILURES` | 8 | failures of its own a message may have before it goes to the dead letters |
| `CONSUMER_CONCURRENCY` | 10 | receive loops of the consumer in one instance |
| `SHUTDOWN_GRACE_MS` | 20000 | the time a stopping instance has before it exits 1 |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | 65000 | how long an idle HTTP connection is kept: longer than the load balancer in front keeps its own |
| `OUTBOX_CLAIM_BATCH` | 100 | events a publisher claims at once |
| `OUTBOX_BATCH_PER_AGGREGATE` | 10 | events of one wallet in one `SendMessageBatch` (SQS takes ten) |
| `OUTBOX_PARALLELISM` | 5 | calls of `SendMessageBatch` at the same time |
| `OUTBOX_RETENTION_HOURS` | 72 | how long a published event is kept |
| `INBOX_RETENTION_DAYS` | 7 | how long an inbox row and a failure count are kept |
| `PURGE_INTERVAL_MS` | 60000 | the time between two purges of old rows |
| `PENDING_LEASE_MS` | 30000 | how long a worker holds a waiting transaction it claimed |
| `PENDING_BATCH` | 20 | waiting transactions a worker claims at once |
| `PENDING_CONCURRENCY` | 4 | wallets a worker resolves at the same time |
| `OUTBOX_REQUEST_TIMEOUT_MS` | a quarter of the lease, 5000 at most | the time limit of one call of the publisher to SQS |
<!-- env:end -->

The SQS client reads `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as the AWS SDK does. The migration runner reads the owner's `DATABASE_URL` and `APP_DB_PASSWORD`, the password it gives to the runtime role.

## Layout

```
src/bootstrap           the composition root, the Nest module, shutdown
src/config              the environment, checked once
src/database            the pool and the transaction, the migrations and their runner, the circuit breaker
src/modules/wallet      the wallet and its ledger: domain, repositories, queries, reconciliation, HTTP
src/modules/wagering    the transaction: the decision (pure), the use case, the worker of waiting transactions, HTTP
src/modules/messaging   the commands consumer and its dead letters, the inbox, the outbox and its publisher
src/modules/observability   health, metrics
src/modules/auth        the port and the guard that refuses nobody
src/shared              Money, the error catalog, the logger, the retry policies
test/                   support (the harness), integration, concurrency, chaos, load, meta
```

## Overload and grouped writes

The main database pool admits at most `DB_POOL_MAX` operations at a time across HTTP, consumer and worker work. Up to `DB_QUEUE_MAX` operations may wait, for at most `DB_QUEUE_WAIT_MS`. Overflow or expiry answers `503 SERVICE_BUSY` with `Retry-After: 1`; no deferred operation executes after that refusal and the database circuit breaker remains closed. An admitted transaction keeps its existing lock, statement and driver timeouts. The publisher has its own pool and health probes use dedicated connections.

`database_admission_active`, `database_admission_queued` and `database_admission_rejected_total` show saturation before the pool. Events of a balance change are inserted together in the financial transaction. The publisher coalesces completed SQS calls for up to 5 ms, without holding fast calls behind a slow one; a crash can leave up to OUTBOX_PARALLELISM sent calls to be redelivered. See `docs/adr/0012-batched-writes-and-database-admission.md`.

Measured results, rejected variants and validation: `docs/PERFORMANCE-BATCHING.md`.

## Where to read more

- **What was decided and why**: `docs/ARCHITECTURE.md`, with the code and the test of each decision, the interpretations and the limitations.
- **Each decision on its own page**: `docs/adr/README.md`.
- **Which test covers which requirement**: `docs/TEST-MATRIX.md`.
- **The load test and what it does not show**: `docs/LOAD-TEST.md`.
- **The grouped writes and the bound on waiting, measured**: `docs/PERFORMANCE-BATCHING.md`.
