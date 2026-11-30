// The inbox step of the use case (plan 5, task 1), through the real database as the runtime role: a command from the queue is deduplicated by
// (consumer, message id) inside the financial transaction, after the lock of the wallet and before the claim of the request.
import { expect } from "bun:test";
import { DbError } from "../../../src/database/db-error";
import { InboxRepository } from "../../../src/modules/messaging/infrastructure/inbox.repository";
import { parseCommandMessage } from "../../../src/modules/messaging/application/command-message";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { ProcessWagerTransaction } from "../../../src/modules/wagering/application/process-wager-transaction";
import { WalletAdmission } from "../../../src/modules/wagering/application/wallet-admission";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { Money } from "../../../src/shared/domain/money";
import { AppError } from "../../../src/shared/errors";
import { systemClock, uuidV7 } from "../../../src/shared/ports";
import { useAppDb } from "../../support/app-db";
import {
  type SubmitBody,
  uuid,
  wagerBody,
  wagerMessage,
} from "../../support/builders";
import { needs } from "../../support/caps";
import { entries } from "../../support/db-queries";
import { assertWalletConsistent } from "../../support/invariants";
import { holdRowLock } from "../../support/sql";

const CONSUMER = "wager-commands";
const app = useAppDb({ lockTimeoutMs: 500 });
const repos = {
  wallets: new WalletRepository(),
  ledger: new LedgerRepository(),
  transactions: new TransactionRepository(),
  outbox: new OutboxRepository(),
  inbox: new InboxRepository(),
};

async function build() {
  const { db } = await app();
  const metrics = new AppMetrics();
  const useCase = new ProcessWagerTransaction({
    db,
    metrics,
    ...repos,
    admission: new WalletAdmission({
      maxInFlight: 1,
      maxQueue: 200,
      maxWaitMs: 5_000,
    }),
    clock: systemClock,
    ids: uuidV7,
    timings: { ttlMs: 3_600_000, backoffBaseMs: 1_000, backoffCapMs: 300_000 },
    rng: () => 1,
  });
  return { useCase, metrics };
}
async function wallet(balance: string) {
  const { db } = await app();
  return new CreateWallet(
    db,
    repos.wallets,
    repos.ledger,
    repos.transactions,
    repos.outbox,
    systemClock,
    uuidV7,
  ).execute(
    {
      playerId: uuid(),
      initialBalance: Money.from({ amount: balance, currency: "BRL" }),
    },
    { correlationId: "seed" },
  );
}
type W = { id: string; playerId: string };
// One delivery: the body as the queue holds it, parsed as the consumer parses it, and run as a command of the queue.
const deliver = (
  useCase: ProcessWagerTransaction,
  body: SubmitBody,
  o: { messageId: string; key?: string },
) => {
  const { messageId, cmd, envelopeHash } = parseCommandMessage(
    JSON.stringify(wagerMessage(body, o)),
  );
  return useCase.execute(cmd, {
    correlationId: messageId,
    source: { type: "SQS", consumerName: CONSUMER, messageId, envelopeHash },
  });
};
const failure = async (p: Promise<unknown>) =>
  (await p.then(
    () => undefined,
    (e: unknown) => e,
  )) as AppError | DbError;
const inboxRows = async (messageId: string) =>
  (await app()).owner.query<{ payload_hash: string }>(
    "select payload_hash from inbox_messages where consumer_name = $1 and message_id = $2",
    [CONSUMER, messageId],
  );
const transactionsOf = async (walletId: string) =>
  Number(
    (
      await (
        await app()
      ).owner.query<{ n: string }>(
        `select count(*) as n from wager_transactions where wallet_id = $1 and kind <> 'OPENING'`,
        [walletId],
      )
    )[0]!.n,
  );
const balanceOf = async (id: string) =>
  (
    await (
      await app()
    ).owner.query<{ balance: string }>(
      "select balance from wallets where id = $1",
      [id],
    )
  )[0]!.balance;
const message = () => `msg-${uuid()}`;

needs("schema")(
  "a first delivery writes the effect and one inbox row, with the hash of the envelope",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const messageId = message();
    const result = await deliver(useCase, body, { messageId });
    expect([
      result.status,
      result.balance?.amount,
      result.idempotentReplay,
    ]).toEqual(["PROCESSED", "75.00", false]);
    const { envelopeHash } = parseCommandMessage(
      JSON.stringify(wagerMessage(body, { messageId })),
    );
    expect(await inboxRows(messageId)).toEqual([
      { payload_hash: envelopeHash },
    ]);
    expect(await balanceOf(w.id)).toBe("75.00");
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
  },
);

// I-3.1
needs("schema")(
  "the same message again is a duplicate delivery: the same transaction, a replay, no second effect and no second row",
  async () => {
    const { owner } = await app();
    const { useCase, metrics } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const messageId = message();
    const first = await deliver(useCase, body, { messageId });
    const again = await deliver(useCase, body, { messageId });
    expect([
      again.transactionId,
      again.status,
      again.balance?.amount,
      again.idempotentReplay,
    ]).toEqual([first.transactionId, "PROCESSED", "75.00", true]);
    expect(await balanceOf(w.id)).toBe("75.00");
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
    expect(await inboxRows(messageId)).toHaveLength(1);
    expect(await metrics.render()).toContain("idempotent_replays_total 1");
    await assertWalletConsistent(owner, w.id);
  },
);

// I-3.2 and I-3.4
needs("schema")(
  "the same message id with another amount, or with another key, is MESSAGE_ID_CONFLICT and writes nothing",
  async () => {
    const { useCase } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const messageId = message();
    await deliver(useCase, body, { messageId });
    const before = {
      balance: await balanceOf(w.id),
      transactions: await transactionsOf(w.id),
    };
    for (const other of [
      { body: { ...body, money: { amount: "26.00", currency: "BRL" } } },
      { body, key: `another-${uuid()}` },
    ]) {
      const error = await failure(
        deliver(useCase, other.body, { messageId, key: other.key }),
      );
      expect([
        error instanceof AppError && error.code,
        error instanceof AppError && error.status,
      ]).toEqual(["MESSAGE_ID_CONFLICT", 409]);
    }
    expect({
      balance: await balanceOf(w.id),
      transactions: await transactionsOf(w.id),
    }).toEqual(before);
    expect(await inboxRows(messageId)).toHaveLength(1);
  },
);

// I-3.3
needs("schema")(
  "another message id with the same key and body writes its own inbox row and no second effect, and answers the first transaction",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const [first, second] = [message(), message()];
    const result = await deliver(useCase, body, { messageId: first });
    const again = await deliver(useCase, body, { messageId: second });
    expect([again.transactionId, again.idempotentReplay]).toEqual([
      result.transactionId,
      true,
    ]);
    expect([
      (await inboxRows(first)).length,
      (await inboxRows(second)).length,
    ]).toEqual([1, 1]);
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
    expect(await balanceOf(w.id)).toBe("75.00");
  },
);

needs("schema")(
  "another message id with the same key and another payload is IDEMPOTENCY_CONFLICT, and its inbox row is not kept",
  async () => {
    const { useCase } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    await deliver(useCase, body, { messageId: message() });
    const second = message();
    const error = await failure(
      deliver(
        useCase,
        { ...body, money: { amount: "30.00", currency: "BRL" } },
        {
          messageId: second,
          key: `${body.providerId}:${body.externalTransactionId}`,
        },
      ),
    );
    expect(error instanceof AppError && error.code).toBe(
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await inboxRows(second)).toEqual([]);
    expect(await balanceOf(w.id)).toBe("75.00");
  },
);

needs("schema")(
  "two deliveries of one message at the same time, from two processes, have one effect and one of them is the replay",
  async () => {
    const { owner } = await app();
    const [a, b] = [await build(), await build()]; // two admissions: nothing in memory serialises them, only the lock of the wallet
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const messageId = message();
    const [x, y] = await Promise.all([
      deliver(a.useCase, body, { messageId }),
      deliver(b.useCase, body, { messageId }),
    ]);
    expect(x.transactionId).toBe(y.transactionId);
    expect([x.idempotentReplay, y.idempotentReplay].sort()).toEqual([
      false,
      true,
    ]);
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
    expect(await inboxRows(messageId)).toHaveLength(1);
    expect(await balanceOf(w.id)).toBe("75.00");
  },
);

needs("schema")(
  "a wallet that does not exist is WALLET_NOT_FOUND and leaves no inbox row, so the message can be delivered again once the wallet exists",
  async () => {
    const { useCase } = await build();
    const ghost = { id: uuid(), playerId: uuid() };
    const messageId = message();
    const error = await failure(
      deliver(
        useCase,
        wagerBody({ wallet: ghost, kind: "BET", amount: "1.00" }),
        { messageId },
      ),
    );
    expect(error instanceof AppError && error.code).toBe("WALLET_NOT_FOUND");
    expect(await inboxRows(messageId)).toEqual([]);
  },
);

needs("schema")(
  "the queue has no shortcut: a duplicate delivery waits for the lock of the wallet like any other command, where HTTP would have answered at once",
  async () => {
    const { useCase } = await build();
    const w = await wallet("100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const messageId = message();
    await deliver(useCase, body, { messageId });
    const hold = await holdRowLock((await app()).url, "wallets", w.id);
    try {
      const error = await failure(deliver(useCase, body, { messageId }));
      expect(error instanceof DbError && error.kind).toBe("LOCK_TIMEOUT");
    } finally {
      await hold.release();
    }
    expect((await deliver(useCase, body, { messageId })).idempotentReplay).toBe(
      true,
    );
  },
);

// the inbox says "I did this" and the transaction is not there: the database was changed behind the service's back
needs("schema")(
  "a stored inbox row with an equal hash and no transaction behind it is an invariant violation, and is stored as FAILED",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("10.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "50.00" }); // rejected: a rejection leaves a transaction and no ledger entry, which can be deleted
    const messageId = message();
    const first = await deliver(useCase, body, { messageId });
    expect(first.status).toBe("REJECTED");
    await owner.query(
      "alter table wager_transactions disable trigger trg_wager_transactions_no_delete",
    );
    await owner.query("delete from wager_transactions where id = $1", [
      first.transactionId,
    ]);
    const error = await failure(deliver(useCase, body, { messageId }));
    expect(error instanceof AppError && error.code).toBe(
      "INTERNAL_INVARIANT_VIOLATION",
    );
    const [row] = await owner.query<{ status: string; failure_code: string }>(
      "select status, failure_code from wager_transactions where wallet_id = $1 and external_transaction_id = $2",
      [w.id, body.externalTransactionId],
    );
    expect(row).toEqual({
      status: "FAILED",
      failure_code: "INTERNAL_INVARIANT_VIOLATION",
    });
  },
);
