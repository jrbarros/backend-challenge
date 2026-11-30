// C-1: the same BET many times in parallel debits once (spec section 8, TEST-DESIGN section 6).
import { expect } from "bun:test";
import {
  money,
  range,
  uuid,
  wagerBody,
  wagerMessage,
} from "../support/builders";
import { needs } from "../support/caps";
import {
  entries,
  eventsForTransaction,
  inboxRows,
} from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import { queueDepth, sendWagerMessage } from "../support/sqs-harness";
import { openWallet, useSuite } from "./_setup";

const suite = useSuite();
// the external id is new for every spec: the key provider-a:<id> is global to the provider inside one suite database
const newBet = (w: { id: string; playerId: string }) =>
  wagerBody({
    wallet: w,
    kind: "BET",
    amount: "25.00",
    externalId: `transaction-${uuid()}`,
  });
const queueEmpty = (url: string) =>
  pollUntil(
    async () => {
      const d = await queueDepth(url);
      return d.visible + d.inFlight + d.delayed === 0;
    },
    { timeoutMs: 30_000, intervalMs: 100, description: `${url} to be drained` },
  );

needs("submit")(
  "C-1 same BET 50 times in parallel debits once",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const body = newBet(w);
    const res = await Promise.all(
      range(50).map((i) => apis[i % 3]!.submit(body)),
    );

    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(
      res.filter((r) => r.status === 200 && r.body.idempotentReplay === true),
    ).toHaveLength(49);
    expect(new Set(res.map((r) => r.body.transactionId)).size).toBe(1);
    const wallet = await apis[2]!.getWallet(w.id);
    expect(wallet.balance).toEqual(money("975.00"));
    expect(wallet.version).toBe(2); // the opening credit and one debit
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    const transactionId = res[0]!.body.transactionId as string;
    expect(
      await eventsForTransaction(
        sql,
        "WagerTransactionProcessed",
        transactionId,
      ),
    ).toHaveLength(1);
    expect(
      await eventsForTransaction(sql, "WalletBalanceChanged", transactionId),
    ).toHaveLength(1);
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit", "consumer")(
  "C-1 via SQS: 50 messages with the same messageId produce one effect",
  async () => {
    const { apis, sql, queues } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const message = wagerMessage(newBet(w), { messageId: `msg-${uuid()}` });
    await Promise.all(range(50).map(() => sendWagerMessage(queues, message))); // each with its own dedup id, so SQS delivers all 50
    await queueEmpty(queues.commands);

    expect((await apis[1]!.getWallet(w.id)).balance).toEqual(money("975.00"));
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    expect(await inboxRows(sql, message.messageId)).toHaveLength(1);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

needs("submit", "consumer")(
  "C-1 mixed: the same key over HTTP and over SQS at once produces one effect",
  async () => {
    const { apis, sql, queues } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const body = newBet(w);
    const [http] = await Promise.all([
      Promise.all(range(25).map((i) => apis[i % 3]!.submit(body))),
      Promise.all(
        range(25).map(() => sendWagerMessage(queues, wagerMessage(body))),
      ), // a messageId of its own each, the same business key
    ]);
    await queueEmpty(queues.commands);

    expect(http.filter((r) => r.status === 201).length).toBeLessThanOrEqual(1); // none when a message won the race
    expect(http.filter((r) => r.status !== 201 && r.status !== 200)).toEqual(
      [],
    );
    expect((await apis[2]!.getWallet(w.id)).balance).toEqual(money("975.00"));
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1);
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);
