# 0011. A call to the events queue carries several wallets, a claim reads a bounded part of each, and a queue that takes nothing is waited out

**Status:** accepted

## Context

Record 0008 sent the events of one wallet in one `SendMessageBatch` call, and made one call for each wallet of a claim. It was the simplest shape in which the order of a wallet could not be broken. The first full run of the load test (`docs/LOAD-TEST.md` is the run made after this record) showed what it cost, in three ways:

- With many wallets, a claim of a hundred events was a hundred wallets of one or two events each: a hundred calls and a hundred marks for a hundred events. The three publishers sent a few hundred events a second while HTTP wrote about a thousand, and the outbox fell behind for the whole run, to almost ten minutes of lag.
- A claim took longer the deeper the backlog was. It sorted every pending event of the wallets it picked to keep ten of each: measured apart on an idle machine, 4 ms against a small backlog and 23 ms against 80 000 pending events over 1 500 wallets.
- With the queue cut and that backlog, each event waited its own backoff, but there were always others that were due. The publishers went through the whole backlog at full speed, claiming and rescheduling, and HTTP paid for it in the database: its p99 was two seconds during the cut.

## Decision

- **One call carries up to ten events of one or several wallets.** The wallets of a claim are packed whole into calls of ten entries: the events of a wallet are never split across two calls, so their order is still the order inside one call, and each entry goes in the message group of its own wallet. Everything else of record 0008 stands, entry by entry: `Successful` is the only proof of delivery, a failed or unnamed entry is retried, and the mark of what was sent is one statement for the call.
- **When a call is refused for what it says** and its events are sent one by one, a transient failure holds back the rest of its own wallet and nothing of another.
- **A claim reads of each wallet only what it may take**: from the head of each wallet, the next ten pending events through the index of the pending events. The work of that step no longer depends on how deep the backlog of the wallet is: the same 80 000 pending events are now a claim of 4 ms.
- **A cycle that publishes nothing is followed by a pause** that doubles from 200 ms to 5 s and ends with the first event that is taken.

## Consequences

A call is used for what it can carry, and the number of calls and of marks for a claim of many wallets falls to a tenth. A queue that is out costs the database one claim every few seconds for each publisher, whatever the size of the backlog, and after it is back the first cycle may come up to five seconds later.

One part of a claim still grows with the backlog: finding the heads. It walks the pending events in the order they were written and asks of each whether it is the first of its wallet, so a wallet with a deep backlog ahead of the others is walked through on every claim (20 000 pending events of one wallet ahead of the rest: 50 ms a claim, where it was 65). Removing it needs the head of each wallet to be known without looking (a column kept by the transaction that publishes the event before it), which is a change of the schema and was left for when a backlog of that shape is seen.

A batch whose entries are of several wallets and that is only partly accepted is the same limit as before, wallet by wallet: the next claim sends what was not accepted, and a consumer of the events orders by `walletVersion` and removes duplicates by `eventId`.

Rejected: one mark for the whole claim instead of one for each call (a publisher that dies would leave up to a hundred sent events unmarked instead of ten); more calls in parallel (the pool of the instance is shared with the HTTP requests); and a larger claim (it does not help when the cost is the number of calls).
