// The SQL of the money path, one method at a time, against the real schema and as the runtime role (plan 4, task 4).
import { expect } from "bun:test";
import { DbError } from "../../../src/database/db-error";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { WalletLedgerEntry } from "../../../src/modules/wallet/domain/ledger-entry";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { businessHash } from "../../../src/modules/wagering/domain/idempotency";
import { WagerTransaction } from "../../../src/modules/wagering/domain/wager-transaction";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { WalletBalanceChanged } from "../../../src/modules/messaging/domain/events";
import { Money } from "../../../src/shared/domain/money";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { useAppDb } from "../../support/app-db";
import {
  assertSystemConsistent,
  assertWalletConsistent,
} from "../../support/invariants";
import { seedWalletWithBet } from "../schema/_rows";

const app = useAppDb();
const wallets = new WalletRepository();
const ledger = new LedgerRepository();
const transactions = new TransactionRepository();
const outbox = new OutboxRepository();
const t0 = new Date("2026-11-29T10:00:00.000Z");
const money = (amount: string) => Money.from({ amount, currency: "BRL" });

function wager(
  walletId: string,
  playerId: string,
  o: Partial<Parameters<typeof WagerTransaction.create>[0]> = {},
) {
  const external = `ext-${uuid()}`;
  const fields = {
    providerId: "provider-a",
    externalTransactionId: external,
    playerId,
    walletId,
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET" as const,
    money: money("10.00"),
  };
  return WagerTransaction.create({
    id: uuid(),
    idempotencyKey: `key-${external}`,
    payloadHash: businessHash({ ...fields, money: fields.money.toJSON() }),
    createdAt: t0,
    ...fields,
    ...o,
  });
}

needs("schema")(
  "wallet: lock reads the wallet as the domain object, and a wallet that is not there is undefined",
  async () => {
    const { db, url } = await app();
    const { wallet } = await seedWalletWithBet(url);
    const locked = await db.transaction((tx) =>
      wallets.lockForUpdate(tx, wallet.id),
    );
    expect([
      locked!.id,
      locked!.playerId,
      locked!.currency,
      locked!.balance.toJSON().amount,
      locked!.version,
    ]).toEqual([wallet.id, wallet.playerId, "BRL", "90.00", 2]);
    expect(
      await db.transaction((tx) => wallets.lockForUpdate(tx, uuid())),
    ).toBeUndefined();
  },
);

needs("schema")(
  "wallet: the lock is FOR NO KEY UPDATE and is taken before anything else in the statement list",
  async () => {
    const { db, url, queries } = await app();
    const { wallet } = await seedWalletWithBet(url);
    queries.length = 0;
    await db.transaction((tx) => wallets.lockForUpdate(tx, wallet.id));
    const lock = queries.find((q) => q.includes("from wallets"));
    expect(lock).toMatch(/for no key update/i);
    expect(
      queries.filter(
        (q) => /for update/i.test(q) && !/for no key update/i.test(q),
      ),
    ).toEqual([]);
  },
);

needs("schema")(
  "wallet: a debit through the repository, with its entry, commits; the version check refuses a stale one",
  async () => {
    const { db, url, owner } = await app();
    const { wallet: seeded } = await seedWalletWithBet(url);
    await db.transaction(async (tx) => {
      const wallet = (await wallets.lockForUpdate(tx, seeded.id))!;
      const bet = wager(wallet.id, wallet.playerId);
      expect(await transactions.claim(tx, bet)).toBe(true);
      const moved = wallet.debit(bet.money, t0);
      if (!moved.ok) throw new Error("the debit should fit");
      bet.markProcessed(undefined, t0);
      await transactions.finalize(tx, bet, { resultBalance: wallet.balance });
      await ledger.insert(
        tx,
        WalletLedgerEntry.create({
          id: uuid(),
          walletId: wallet.id,
          transactionId: bet.id,
          line: moved.line,
          createdAt: t0,
        }),
      );
      await wallets.updateBalance(tx, wallet, 2);
    });
    expect(
      (
        await owner.query<{ balance: string; version: number }>(
          "select balance, version from wallets where id = $1",
          [seeded.id],
        )
      )[0],
    ).toEqual({ balance: "80.00", version: 3 });
    await assertWalletConsistent(owner, seeded.id);

    const stale = await db
      .transaction(async (tx) => {
        const wallet = (await wallets.lockForUpdate(tx, seeded.id))!;
        wallet.debit(money("1.00"), t0);
        await wallets.updateBalance(tx, wallet, 2); // the wallet is at version 3 now
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(stale).toBeInstanceOf(DbError);
    expect((stale as DbError).kind).toBe("INVARIANT");
  },
);

needs("schema")(
  "claim: true the first time, false for the same key and for the same external id under another key",
  async () => {
    const { db, url } = await app();
    const { wallet } = await seedWalletWithBet(url);
    const first = wager(wallet.id, wallet.playerId);
    expect(await db.transaction((tx) => transactions.claim(tx, first))).toBe(
      true,
    );
    const sameKey = wager(wallet.id, wallet.playerId, {
      idempotencyKey: first.idempotencyKey,
    });
    const sameExternal = wager(wallet.id, wallet.playerId, {
      externalTransactionId: first.externalTransactionId,
    });
    expect(await db.transaction((tx) => transactions.claim(tx, sameKey))).toBe(
      false,
    );
    expect(
      await db.transaction((tx) => transactions.claim(tx, sameExternal)),
    ).toBe(false);
    expect(
      await db.transaction((tx) =>
        transactions.claim(tx, wager(wallet.id, wallet.playerId)),
      ),
    ).toBe(true);
  },
);

needs("schema")(
  "findIdentities finds the key and the external id each on its own, under the provider only",
  async () => {
    const { db, url } = await app();
    const { wallet } = await seedWalletWithBet(url);
    const a = wager(wallet.id, wallet.playerId);
    const b = wager(wallet.id, wallet.playerId);
    await db.transaction(async (tx) => {
      await transactions.claim(tx, a);
      await transactions.claim(tx, b);
    });
    const both = await transactions.findIdentities(
      db,
      "provider-a",
      a.idempotencyKey,
      a.externalTransactionId,
    );
    expect([both.byKey?.id, both.byExternal?.id]).toEqual([a.id, a.id]);
    const split = await transactions.findIdentities(
      db,
      "provider-a",
      a.idempotencyKey,
      b.externalTransactionId,
    );
    expect([split.byKey?.id, split.byExternal?.id]).toEqual([a.id, b.id]);
    const onlyKey = await transactions.findIdentities(
      db,
      "provider-a",
      a.idempotencyKey,
      "nobody",
    );
    expect([onlyKey.byKey?.id, onlyKey.byExternal]).toEqual([a.id, undefined]);
    const otherProvider = await transactions.findIdentities(
      db,
      "provider-b",
      a.idempotencyKey,
      a.externalTransactionId,
    );
    expect([otherProvider.byKey, otherProvider.byExternal]).toEqual([
      undefined,
      undefined,
    ]);
    expect(
      await transactions.findIdentities(db, "provider-a", "nope", "nope"),
    ).toEqual({});
  },
);

needs("schema")(
  "findReference reports reversed only after a PROCESSED reversal, never after a rejected one",
  async () => {
    const { db, url } = await app();
    const { wallet, bet } = await seedWalletWithBet(url);
    const find = () =>
      db.transaction((tx) =>
        transactions.findReference(tx, "provider-a", bet.externalTransactionId),
      );
    expect((await find())!).toMatchObject({
      id: bet.id,
      providerId: "provider-a",
      walletId: wallet.id,
      kind: "BET",
      status: "PROCESSED",
      reversed: false,
    });
    expect((await find())!.money.toJSON()).toEqual({
      amount: "10.00",
      currency: "BRL",
    });
    expect(
      await db.transaction((tx) =>
        transactions.findReference(tx, "provider-a", "nothing"),
      ),
    ).toBeUndefined();

    await db.transaction(async (tx) => {
      const refund = wager(wallet.id, wallet.playerId, {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      });
      await transactions.claim(tx, refund);
      refund.reject("AMOUNT_MISMATCH", t0);
      await transactions.finalize(tx, refund, {
        resultBalance: money("90.00"),
      });
    });
    expect((await find())!.reversed).toBe(false);
  },
);

needs("schema")(
  "finalize leaves rows that satisfy every rule of the schema, for each way a transaction ends or waits",
  async () => {
    const { db, url, owner } = await app();
    const { wallet, bet } = await seedWalletWithBet(url);
    const ids: string[] = [];
    await db.transaction(async (tx) => {
      const rejected = wager(wallet.id, wallet.playerId);
      await transactions.claim(tx, rejected);
      rejected.reject("INSUFFICIENT_FUNDS", t0);
      await transactions.finalize(tx, rejected, {
        resultBalance: money("90.00"),
      });

      const waiting = wager(wallet.id, wallet.playerId, {
        kind: "REFUND",
        referenceExternalTransactionId: "not-yet",
      });
      await transactions.claim(tx, waiting);
      waiting.markPendingReference();
      await transactions.finalize(tx, waiting, {
        expiresAt: new Date("2026-11-29T11:00:00.000Z"),
        nextAttemptAt: new Date("2026-11-29T10:00:01.000Z"),
      });

      const loss = wager(wallet.id, wallet.playerId, {
        kind: "LOSS",
        money: money("0.00"),
      });
      await transactions.claim(tx, loss);
      loss.markProcessed(bet.id, t0);
      await transactions.finalize(tx, loss, { resultBalance: money("90.00") });
      ids.push(rejected.id, waiting.id, loss.id);
    });
    const rows = await owner.query<{
      id: string;
      status: string;
      failure_code: string | null;
      result_balance_amount: string | null;
      expires_at: Date | null;
      reference_transaction_id: string | null;
    }>(
      "select id, status, failure_code, result_balance_amount, expires_at, reference_transaction_id from wager_transactions where id = any($1::uuid[]) order by status",
      [ids],
    );
    expect(
      rows.map((r) => [
        r.status,
        r.failure_code,
        r.result_balance_amount,
        r.expires_at !== null,
        r.reference_transaction_id,
      ]),
    ).toEqual([
      ["PENDING_REFERENCE", null, null, true, null],
      ["PROCESSED", null, "90.00", false, bet.id],
      ["REJECTED", "INSUFFICIENT_FUNDS", "90.00", false, null],
    ]);
    await assertSystemConsistent(owner);
  },
);

needs("schema")(
  "insertFailed writes a FAILED row once, and the row of a key that was claimed and rolled back is free for it",
  async () => {
    const { db, url } = await app();
    const { wallet } = await seedWalletWithBet(url);
    const failed = wager(wallet.id, wallet.playerId);
    failed.fail("INTERNAL_INVARIANT_VIOLATION", t0);
    expect(
      await db.transaction((tx) => transactions.insertFailed(tx, failed)),
    ).toBe(true);
    const again = wager(wallet.id, wallet.playerId, {
      idempotencyKey: failed.idempotencyKey,
    });
    again.fail("INTERNAL_INVARIANT_VIOLATION", t0);
    expect(
      await db.transaction((tx) => transactions.insertFailed(tx, again)),
    ).toBe(false);
    const [row] = await db.read<{ status: string; failure_code: string }>(
      "select status, failure_code from wager_transactions where id = ?",
      [failed.id],
    );
    expect(row).toEqual({
      status: "FAILED",
      failure_code: "INTERNAL_INVARIANT_VIOLATION",
    });
  },
);

needs("schema")(
  "outbox: an event is written with its id, wallet, type and envelope",
  async () => {
    const { db, url, owner } = await app();
    const { wallet } = await seedWalletWithBet(url);
    const event = WalletBalanceChanged.from(
      {
        walletId: wallet.id,
        transactionId: uuid(),
        line: {
          direction: "DEBIT",
          amount: money("1.00"),
          balanceBefore: money("90.00"),
          balanceAfter: money("89.00"),
          walletVersion: 3,
        },
      },
      {
        eventId: uuid(),
        correlationId: "corr-1",
        causationId: "cause-1",
        occurredAt: t0,
      },
    );
    await db.transaction((tx) => outbox.insert(tx, event));
    const [row] = await owner.query<{
      id: string;
      aggregate_id: string;
      event_type: string;
      payload: {
        eventId: string;
        correlationId: string;
        data: { walletVersion: number };
      };
    }>("select * from outbox_messages where id = $1", [event.eventId]);
    expect([
      row!.id,
      row!.aggregate_id,
      row!.event_type,
      row!.payload.eventId,
      row!.payload.correlationId,
      row!.payload.data.walletVersion,
    ]).toEqual([
      event.eventId,
      wallet.id,
      "WalletBalanceChanged",
      event.eventId,
      "corr-1",
      3,
    ]);
  },
);
