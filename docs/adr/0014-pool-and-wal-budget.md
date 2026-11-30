# 0014. The pool, the admission wait and the WAL budget

**Status:** accepted. It changes the defaults of [0012](0012-batched-writes-and-database-admission.md).

## Context

Under the black-box bench on the load server (32 cores, one SATA SSD of the consumer kind, PostgreSQL in a container, three replicas), this service answered `503 SERVICE_BUSY` to a share of an open loop above 1 000 requests a second. What the runs showed:

- **Every 503 was the admission before the pool.** `database_admission_rejected_total` summed 9 678 over the three replicas against 9 654 answers of 503 on HTTP. There were no lock timeouts and no pool timeouts.
- **The disk was the limit.** It was 91% to 99% busy for the whole run. The time of a write was 2 ms for the first 50 seconds of load and 15 to 64 ms after that. Commits a second fell from about 3 500 to between 270 and 900, and 30 of the 34 busy backends waited on a lightweight lock, the one of the WAL write. A group commit carries at most one commit for each connection that waits, so with 30 connections (three replicas of 10) the rate of commits is about the connections divided by the time of one flush.
- **The WAL budget was too small.** With the default of 1 GB, a run wrote 1.9 GB of WAL for 164 000 operations, that is 11.9 KB and 53.5 records an operation. It caused four checkpoints requested by volume, with 68 to 84 seconds of writing, and 53% of the WAL was full page images. With `max_wal_size=8GB` it was 8.1 KB an operation, no checkpoint requested during the load, and 1% of full page images.
- **Without the disk there was nothing to refuse.** The same code, with the database in memory, answered an open loop of 1 172 a second with no 503 and a median of 2 ms, and served 3 454 a second to 32 users in a closed loop.

So the refusals come from the disk. What the service decides is whether a slow disk shows up as refusals or as latency.

## Decision

- `DB_POOL_MAX` goes from 10 to 20: more connections waiting on one flush means more commits for each flush.
- `DB_QUEUE_WAIT_MS` goes from 100 to 500 and `DB_QUEUE_MAX` from 64 to 128. A request that cannot enter the pool still gets `503 SERVICE_BUSY` with `Retry-After: 1`, and it still never runs after the refusal.
- In `docker-compose.yml` the PostgreSQL service starts with `max_wal_size=8GB`, `checkpoint_timeout=30min` and `max_connections=200` (23 connections for each replica, so eight replicas fit). `fsync` and `synchronous_commit` stay on.

## What was measured

The full bench, a new database, three replicas, repeated in pairs inside the same half hour, because the disk gets slower as the hours of writes add up (the same configuration gave 1 631 a second at 128 users in the morning of the runs and 817 to 966 in the evening).

| Pool |     Wait | 128 users, a second | 503 at 128 | p99 at 128 | Open loop 1 154 a second: answered within 1 s |   503 |
| ---: | -------: | ------------------: | ---------: | ---------: | --------------------------------------------: | ----: |
|   10 |   100 ms |                 817 |      30.2% |     625 ms |                                           370 | 65.2% |
|   20 |   100 ms |                 966 |      21.0% |     901 ms |                                           681 | 40.9% |
|   10 |   500 ms |               1 277 |       1.6% |     638 ms |                                           818 | 23.9% |
|   20 |   500 ms |               1 268 |       1.2% |     652 ms |                                           897 | 20.6% |
|   20 | 2 000 ms |               1 506 |       0.0% |     728 ms |                                         1 071 |  2.0% |

The pool of 20 was better than the pool of 10 in the same window with either wait, and the wait of 500 ms was far better than 100 ms with either pool.

## Consequences

- At 128 users the refusals fall from between 3.7% and 39% to about 1%.
- An open loop above 1 000 a second still gets 20% to 40% of 503 on this disk. Only a faster disk removes that (in memory: none).
- A refused request now waits up to 500 ms for its 503 instead of 100 ms. The provider keeps what it had: the same key can be sent again, and the first attempt never ran.
- The replica holds up to 23 connections. Past eight replicas, `max_connections` has to grow.
- With a WAL budget of 8 GB and a checkpoint every 30 minutes, the recovery after a crash can replay up to that much WAL, so a restart after a crash takes longer. Durability does not change.

## Rejected

- **A wait of 2 s with a queue of 256.** It gave the best numbers at 128 users (no 503) and at 1 154 a second (2%), but a refusal then takes two seconds to be answered, which spends a provider's timeout, and the difference to 500 ms inside the noise of this disk was not enough for it.
- **Keeping 100 ms because an earlier laptop test found 250 ms worse** (`docs/PERFORMANCE-BATCHING.md`). That machine was limited by the CPU, where waiting only builds a queue. On a machine limited by the disk a wait absorbs the stalls of the flush.
- **No admission at all**, an unbounded queue before the pool. It never refuses, but the queue grows with the overload and the answers get late: with a wait of 2 s (the closest measured) the median answer of an open loop of 1 082 a second took 1.2 s and the p99 5.8 s.
- **`synchronous_commit=off` or `fsync=off`.** They would raise every number by losing committed transactions in a crash, which a ledger cannot do.

## Not done

The outbox costs 23 WAL records an operation (six indexes and two updates for each event, because of the lease of 0008). Without the publisher the same load gave 2 020 a second at 128 users against about 1 650, and 6.5 KB of WAL an operation against 11.9. Fewer indexes or one update less for each event are the next saving. They were not measured.
