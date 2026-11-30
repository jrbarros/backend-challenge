// Before the reconciliation: the requests that ended with no definitive answer. A 503, or a connection that died, does not say whether the
// transaction was stored: the commit may have happened and its answer been lost (a database that froze with the COMMIT on its way applies it
// when it is back, after the service gave up and answered 503). A provider in that position sends the same request again with the same key, and
// is told: a replay if it had been applied, a first answer if it had not. The tool does the same, and it is that answer that goes into the
// record of the client. Without this, a run is called invalid for something the system did right.
import type { ApiClient } from "../../support/api-client";
import type { SubmitBody } from "../../support/builders";
import type { OutcomeLedger } from "../../support/outcome-ledger";

export interface Unsettled {
  body: SubmitBody;
  key: string;
  refKind?: string;
}
export interface Settled {
  asked: number; // requests that had no definitive answer when the load ended
  alreadyApplied: number; // answered as a replay: the effect was there, and only its answer had been lost
  appliedNow: number; // answered as new: nothing had been stored, and the request was applied when it was sent again
  rejected: number; // answered definitively with no effect (a rejection, a conflict, a transaction that waits)
  unresolved: number; // still a 503 or no answer after every attempt: the record keeps them as not applied
}

export async function settleUnknown(o: {
  apis: ApiClient[];
  outcomes: OutcomeLedger;
  unsettled: Map<string, Unsettled>;
  attempts?: number;
  pauseMs?: number;
  concurrency?: number;
}): Promise<Settled> {
  const settled: Settled = {
    asked: o.unsettled.size,
    alreadyApplied: 0,
    appliedNow: 0,
    rejected: 0,
    unresolved: 0,
  };
  const pending = [...o.unsettled.values()];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < pending.length; i = next++) {
      const { body, key, refKind } = pending[i]!;
      let answer:
        | {
            status: number;
            body: { transactionId?: string; idempotentReplay?: boolean };
          }
        | undefined;
      for (
        let attempt = 0;
        attempt < (o.attempts ?? 20) && answer === undefined;
        attempt++
      ) {
        if (attempt > 0) await Bun.sleep(o.pauseMs ?? 500);
        try {
          const res = await o.apis[(i + attempt) % o.apis.length]!.submit(
            body,
            { key },
          );
          if (res.status !== 503) answer = res;
        } catch {
          // refused, reset, timed out: ask again
        }
      }
      if (answer === undefined) {
        settled.unresolved++;
        continue;
      }
      o.outcomes.record({
        key,
        walletId: body.walletId,
        kind: body.kind,
        refKind,
        amount: body.money.amount,
        status: answer.status,
        transactionId: answer.body?.transactionId,
        replay: answer.body?.idempotentReplay,
      });
      o.unsettled.delete(key);
      if (answer.status === 200) settled.alreadyApplied++;
      else if (answer.status === 201) settled.appliedNow++;
      else settled.rejected++;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(o.concurrency ?? 16, pending.length) },
      worker,
    ),
  );
  return settled;
}
