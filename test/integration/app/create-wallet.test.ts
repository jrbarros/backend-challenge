// Opening a wallet: the wallet, and when it opens with money the internal OPENING transaction, its CREDIT entry at version 1 and the two events
// of an applied transaction that changed the balance, all in one transaction (README section 9).
import { expect } from "bun:test";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { Money } from "../../../src/shared/domain/money";
import { AppError } from "../../../src/shared/errors";
import {
  uuidV7,
  type Clock,
  type IdGenerator,
} from "../../../src/shared/ports";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { useAppDb } from "../../support/app-db";
import { entries } from "../../support/db-queries";
import {
  assertSystemConsistent,
  assertWalletConsistent,
} from "../../support/invariants";

const app = useAppDb();
const t0 = new Date("2026-11-29T10:00:00.000Z");
const clock: Clock = { now: () => t0 };
const money = (amount: string, currency = "BRL") =>
  Money.from({ amount, currency });
const service = async (ids: IdGenerator = uuidV7) => {
  const { db } = await app();
  return new CreateWallet(
    db,
    new WalletRepository(),
    new LedgerRepository(),
    new TransactionRepository(),
    new OutboxRepository(),
    clock,
    ids,
  );
};
const refused = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as AppError;

needs("schema")(
  "a wallet opened with 1000.00 has version 1, the OPENING transaction, the CREDIT entry from zero and the two events of an applied transaction",
  async () => {
    const { owner } = await app();
    const playerId = uuid();
    const created = await (
      await service()
    ).execute(
      { playerId, initialBalance: money("1000.00") },
      { correlationId: "corr-1" },
    );
    expect(created).toEqual({
      id: expect.any(String),
      playerId,
      balance: { amount: "1000.00", currency: "BRL" },
      version: 1,
    });

    const [wallet] = await owner.query<{
      balance: string;
      version: number;
      created_at: Date;
    }>("select balance, version, created_at from wallets where id = $1", [
      created.id,
    ]);
    expect([wallet!.balance, wallet!.version, wallet!.created_at]).toEqual([
      "1000.00",
      1,
      t0,
    ]);
    const [opening] = await owner.query<Record<string, unknown>>(
      "select * from wager_transactions where wallet_id = $1",
      [created.id],
    );
    expect(opening).toMatchObject({
      kind: "OPENING",
      status: "PROCESSED",
      provider_id: "internal",
      external_transaction_id: `opening:${created.id}`,
      amount: "1000.00",
      currency: "BRL",
      result_balance_amount: "1000.00",
      result_balance_currency: "BRL",
      player_id: playerId,
    });
    const [entry] = await entries(owner, created.id);
    expect(entry).toMatchObject({
      direction: "CREDIT",
      amount: "1000.00",
      balance_before: "0.00",
      balance_after: "1000.00",
      wallet_version: 1,
      transaction_id: opening!.id,
    });
    const events = await owner.query<{
      event_type: string;
      payload: {
        correlationId: string;
        causationId: string;
        data: Record<string, unknown>;
      };
    }>(
      "select event_type, payload from outbox_messages where aggregate_id = $1 order by seq",
      [created.id],
    );
    // the statement asks for WagerTransactionProcessed for any applied transaction: an OPENING is one, so it has the two events of a BET, in their order
    expect(
      events.map((e) => [
        e.event_type,
        e.payload.correlationId,
        e.payload.causationId,
      ]),
    ).toEqual([
      ["WagerTransactionProcessed", "corr-1", opening!.id as string],
      ["WalletBalanceChanged", "corr-1", opening!.id as string],
    ]);
    expect(events[0]!.payload.data).toMatchObject({
      transactionId: opening!.id,
      providerId: "internal",
      externalTransactionId: `opening:${created.id}`,
      walletId: created.id,
      playerId,
      kind: "OPENING",
      status: "PROCESSED",
      money: { amount: "1000.00", currency: "BRL" },
      balance: { amount: "1000.00", currency: "BRL" },
      walletVersion: 1,
    });
    expect(events[1]!.payload.data).toMatchObject({
      walletVersion: 1,
      direction: "CREDIT",
      transactionId: opening!.id,
    });
    await assertWalletConsistent(owner, created.id);
  },
);

needs("schema")(
  "a wallet opened at zero has version 1 and no transaction, no entry and no event",
  async () => {
    const { owner } = await app();
    const created = await (
      await service()
    ).execute(
      { playerId: uuid(), initialBalance: money("0.00") },
      { correlationId: "corr-2" },
    );
    expect([created.balance.amount, created.version]).toEqual(["0.00", 1]);
    expect(
      await owner.query(
        "select 1 from wager_transactions where wallet_id = $1",
        [created.id],
      ),
    ).toHaveLength(0);
    expect(await entries(owner, created.id)).toHaveLength(0);
    expect(
      await owner.query(
        "select 1 from outbox_messages where aggregate_id = $1",
        [created.id],
      ),
    ).toHaveLength(0);
    await assertSystemConsistent(owner);
  },
);

needs("schema")(
  "the same player in the same currency twice is WALLET_ALREADY_EXISTS, in another currency it is another wallet",
  async () => {
    const create = await service();
    const playerId = uuid();
    await create.execute(
      { playerId, initialBalance: money("5.00") },
      { correlationId: "c" },
    );
    const error = await refused(
      create.execute(
        { playerId, initialBalance: money("7.00") },
        { correlationId: "c" },
      ),
    );
    expect([error.name, error.code, error.status]).toEqual([
      "AppError",
      "WALLET_ALREADY_EXISTS",
      409,
    ]);
    const other = await create.execute(
      { playerId, initialBalance: money("7.00", "USD") },
      { correlationId: "c" },
    );
    expect(other.balance).toEqual({ amount: "7.00", currency: "USD" });
  },
);

needs("schema")(
  "opening is one transaction: when the ledger refuses, the wallet is not left behind",
  async () => {
    const { owner } = await app();
    const create = await service();
    const playerId = uuid();
    await owner.query(
      `create or replace function test_refuse_ledger() returns trigger language plpgsql as $$ begin raise exception 'refused for the test' using errcode = 'P0001'; end $$`,
    );
    await owner.query(
      "create trigger test_refuse_ledger before insert on wallet_ledger_entries for each row execute function test_refuse_ledger()",
    );
    try {
      const error = await create
        .execute(
          { playerId, initialBalance: money("50.00") },
          { correlationId: "c" },
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeDefined();
      expect(
        await owner.query("select 1 from wallets where player_id = $1", [
          playerId,
        ]),
      ).toHaveLength(0);
      expect(
        await owner.query(
          "select 1 from wager_transactions where player_id = $1",
          [playerId],
        ),
      ).toHaveLength(0);
    } finally {
      await owner.query(
        "drop trigger test_refuse_ledger on wallet_ledger_entries",
      );
      await owner.query("drop function test_refuse_ledger()");
    }
    expect(
      (
        await create.execute(
          { playerId, initialBalance: money("50.00") },
          { correlationId: "c" },
        )
      ).version,
    ).toBe(1); // and the player can try again
  },
);

needs("schema")(
  "the ids come from the generator: the wallet, the OPENING transaction, the entry and the two events each get their own",
  async () => {
    const { owner } = await app();
    let n = 0;
    const ids: IdGenerator = {
      next: () =>
        `00000000-0000-7000-8000-${String(++n + 900_000_000_000).padStart(12, "0")}`,
    };
    const created = await (
      await service(ids)
    ).execute(
      { playerId: uuid(), initialBalance: money("1.00") },
      { correlationId: "c" },
    );
    expect(created.id).toMatch(/^00000000-0000-7000-8000-9000000000\d\d$/);
    const rows = await owner.query<{ id: string }>(
      `select id from wager_transactions where wallet_id = $1 union all select id from wallet_ledger_entries where wallet_id = $1 union all select id from outbox_messages where aggregate_id = $1`,
      [created.id],
    );
    expect(new Set([created.id, ...rows.map((r) => r.id)]).size).toBe(5);
  },
);
