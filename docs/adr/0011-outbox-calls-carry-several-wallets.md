# 0011. The plan of a claim is fixed by how it is written; a call carries several wallets; a queue that takes nothing is waited out

**Status:** accepted

## Context

Record 0008 sent the events of one wallet in one `SendMessageBatch` call, one call for each wallet of a claim, and left the plan of the claim to the planner. The load test (`docs/LOAD-TEST.md` is the run made after this record) showed the outbox falling behind for a whole run, to minutes of lag, and three full runs and the measurements between them found four causes. The first is the one that mattered:

- **The plan of a claim followed the statistics, and the statistics lie about a backlog.** There are two indexes over the pending events, one by `seq` (to find the heads in order) and one by aggregate (to find the head of a wallet and its next events). While the publishers keep up, nothing is pending when the statistics are taken; the planner then holds both indexes to be free, and it walked the one by `seq` for the lookups by aggregate. Against a history of a million published events and a backlog of 100 000 pending ones, a claim of a hundred events took 60 ms with fresh statistics and **1.5 s** with statistics taken when nothing was pending. So the moment a backlog appeared, the claims became slow, the backlog grew, and the publishers spent the database on walking an index: HTTP lost half its throughput in the run where this was at its worst.
- A claim sorted every pending event of the wallets it picked, to keep ten of each.
- With many wallets, a claim of a hundred events was a hundred calls and a hundred marks.
- With the queue cut and a backlog, each event waited its own backoff, but there were always others that were due: the publishers went through the whole backlog at full speed, claiming and rescheduling.

## Decision

- **Each step of a claim can use one index, by how its condition is written.** The index by `seq` carries one more condition in its definition, `attempts >= 0`, which is always true; only the walk in `seq` order says that condition, so only that step can use that index. The lookups by aggregate are then left with the index by aggregate, and the rows to lease are found by id, their state checked in a form that no partial index answers to. The same claim takes 4 ms whatever the statistics say, and a test holds the plan to it with statistics taken when nothing was pending.
- **A claim reads of each wallet only what it may take**: from the head of each wallet, the next ten pending events through the index by aggregate, instead of every pending event of the wallet.
- **One call carries up to ten events of one or several wallets.** The wallets of a claim are packed whole into calls of ten entries: the events of a wallet are never split across two calls, so their order is still the order inside one call, and each entry goes in the message group of its own wallet. Everything else of record 0008 stands, entry by entry: `Successful` is the only proof of delivery, a failed or unnamed entry is retried, and the mark of what was sent is one statement for the call.
- **When a call is refused for what it says** and its events are sent one by one, a transient failure holds back the rest of its own wallet and nothing of another.
- **A cycle that publishes nothing is followed by a pause** that doubles from 200 ms to 5 s and ends with the first event that is taken.

## Consequences

A call is used for what it can carry, and the number of calls and of marks for a claim of many wallets falls to a tenth. A queue that is out costs the database one claim every few seconds for each publisher, whatever the size of the backlog, and after it is back the first cycle may come up to five seconds later.

An always-true condition in an index is not something one expects to read, and it is the kind of thing that is deleted by whoever tidies up: the migration and the statement both say why it is there, and the test fails if it goes.

One part of a claim still grows with the backlog: finding the heads. It walks the pending events in the order they were written and asks of each whether it is the first of its wallet, so a wallet with a deep backlog ahead of the others is walked through on every claim (20 000 pending events of one wallet ahead of the rest: about 50 ms a claim). Removing it needs the head of each wallet to be known without looking (a column kept by the transaction that publishes the event before it), which is a change of the schema and was left for when a backlog of that shape is seen.

A batch whose entries are of several wallets and that is only partly accepted is the same limit as before, wallet by wallet: the next claim sends what was not accepted, and a consumer of the events orders by `walletVersion` and removes duplicates by `eventId`.

Rejected: leaving the plan to the statistics and analysing the table more often (a backlog appears faster than any analysis); a planner hint (PostgreSQL has none); one mark for the whole claim instead of one for each call (a publisher that dies would leave up to a hundred sent events unmarked instead of ten); more calls in parallel (the pool of the instance is shared with the HTTP requests); and a larger claim (it does not help when the cost is the number of calls).
