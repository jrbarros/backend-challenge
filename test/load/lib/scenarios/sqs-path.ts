// L-5: the path of the queue. Commands are put on the commands queue and the app (three instances, the consumer of each) takes them, applies them
// and answers nothing: the time from the first send until each has an effect, or is in the dead-letter queue, is the number.
import {
  uuid,
  wagerBody,
  wagerMessage,
  type WagerMessage,
} from "../../../support/builders";
import type { SqlClient } from "../../../support/sql";
import {
  type QueueSet,
  queueDepth,
  sendWagerMessage,
} from "../../../support/sqs-harness";

// Each wallet gets a BET and then a WIN of the same amount, so it ends where it began and what the client recorded of it stays true: these
// commands are not in the record. The wallets are the ones already in the database with funds, from the phases before.
export async function runSqsPath(o: {
  queues: QueueSet;
  messages: number;
  sql: SqlClient;
  senders?: number; // wallets sent to at once; the messages of one wallet go one after the other, which is the order the queue keeps
  pollMs?: number;
  timeoutMs?: number;
}): Promise<{ drainMs: number; msgPerSec: number; dlq: number }> {
  if (!Number.isInteger(o.messages) || o.messages < 2 || o.messages % 2 !== 0)
    throw new RangeError(
      `messages must be an even number of at least 2 (BET and WIN pairs), got ${o.messages}`,
    );
  const wallets = await o.sql.query<{ id: string; player_id: string }>(
    "select id::text as id, player_id::text as player_id from wallets where balance >= 10 order by id limit 50",
  );
  if (wallets.length === 0)
    throw new Error(
      "sqs path needs wallets with funds to bet on (a balance of 10.00 or more): the wallet phases come first",
    );

  const runId = uuid();
  const byWallet = new Map<string, WagerMessage[]>();
  for (let pair = 0; pair < o.messages / 2; pair++) {
    const wallet = wallets[pair % wallets.length]!;
    const messages = byWallet.get(wallet.id) ?? [];
    byWallet.set(wallet.id, messages);
    for (const kind of ["BET", "WIN"] as const) {
      messages.push(
        wagerMessage(
          wagerBody({
            wallet: { id: wallet.id, playerId: wallet.player_id },
            kind,
            amount: "1.00",
            externalId: `l5-${runId}-${pair}-${kind}`,
          }),
        ),
      );
    }
  }

  // What is counted, by the unique index of the table: the rows of exactly these commands. (Counting by the prefix of the external id read the
  // whole table twice a second, with three backends, while it was measuring how fast that table was written.)
  const sent = [...byWallet.values()].flat();
  const providerId = sent[0]!.data.providerId;
  const externalIds = sent.map((message) => message.data.externalTransactionId);

  const started = performance.now(); // the first send: what is measured is the whole path, sending included
  const lists = [...byWallet.values()];
  await Promise.all(
    Array.from({ length: Math.min(o.senders ?? 8, lists.length) }, async () => {
      for (let list = lists.pop(); list; list = lists.pop())
        for (const message of list) await sendWagerMessage(o.queues, message);
    }),
  );

  const deadline = started + (o.timeoutMs ?? 300_000);
  for (;;) {
    const [{ n }] = await o.sql.query<{ n: number }>(
      "select count(*)::int as n from wager_transactions where provider_id = $1 and external_transaction_id = any($2::text[])",
      [providerId, externalIds],
    );
    const { visible, inFlight, delayed } = await queueDepth(o.queues.dlq);
    const dlq = visible + inFlight + delayed;
    if (n + dlq >= o.messages) {
      const drainMs = performance.now() - started;
      return { drainMs, msgPerSec: o.messages / (drainMs / 1000), dlq };
    }
    if (performance.now() >= deadline)
      return { drainMs: Number.NaN, msgPerSec: Number.NaN, dlq };
    await Bun.sleep(o.pollMs ?? 500);
  }
}
