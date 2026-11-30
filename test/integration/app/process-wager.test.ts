// The use case through the real database, as the runtime role (plan 4, task 5): every kind, every outcome, replay, conflicts, atomicity.
import { expect } from "bun:test";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { InboxRepository } from "../../../src/modules/messaging/infrastructure/inbox.repository";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import type { Wallet } from "../../../src/modules/wallet/domain/wallet";
import {
  ProcessWagerTransaction,
  type SubmitResult,
} from "../../../src/modules/wagering/application/process-wager-transaction";
import { WalletAdmission } from "../../../src/modules/wagering/application/wallet-admission";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import {
  type SubmitCommand,
  parseSubmit,
} from "../../../src/modules/wagering/http/wagering.schemas";
import { DbError } from "../../../src/database/db-error";
import { Money } from "../../../src/shared/domain/money";
import { AppError } from "../../../src/shared/errors";
import {
  type Clock,
  type IdGenerator,
  systemClock,
  uuidV7,
} from "../../../src/shared/ports";
import { needs } from "../../support/caps";
import { type WagerKind, uuid, wagerBody } from "../../support/builders";
import { useAppDb } from "../../support/app-db";
import {
  entries,
  eventsForTransaction,
  eventsOfType,
} from "../../support/db-queries";
import {
  assertSystemConsistent,
  assertWalletConsistent,
} from "../../support/invariants";
import { holdRowLock } from "../../support/sql";
import { insertWallet } from "../schema/_rows";

const app = useAppDb({ lockTimeoutMs: 500 });
const repos = {
  wallets: new WalletRepository(),
  ledger: new LedgerRepository(),
  transactions: new TransactionRepository(),
  outbox: new OutboxRepository(),
  inbox: new InboxRepository(),
};
const CTX = { correlationId: "corr-test", source: { type: "HTTP" as const } };

async function build(
  o: {
    clock?: Clock;
    ids?: IdGenerator;
    wallets?: WalletRepository;
    admission?: WalletAdmission;
  } = {},
) {
  const { db } = await app();
  const metrics = new AppMetrics();
  const useCase = new ProcessWagerTransaction({
    db,
    metrics,
    ...repos,
    wallets: o.wallets ?? repos.wallets,
    admission:
      o.admission ??
      new WalletAdmission({ maxInFlight: 1, maxQueue: 200, maxWaitMs: 5_000 }),
    clock: o.clock ?? systemClock,
    ids: o.ids ?? uuidV7,
    timings: { ttlMs: 3_600_000, backoffBaseMs: 1_000, backoffCapMs: 300_000 },
    rng: () => 1,
  });
  return { useCase, metrics };
}
async function wallet(balance: string, currency = "BRL") {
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
      initialBalance: Money.from({ amount: balance, currency }),
    },
    { correlationId: "seed" },
  );
}
type W = { id: string; playerId: string };
const command = (
  w: W,
  kind: WagerKind,
  amount: string,
  o: {
    externalId?: string;
    reference?: string;
    currency?: string;
    key?: string;
    providerId?: string;
    playerId?: string;
  } = {},
): SubmitCommand => {
  const body = wagerBody({
    wallet: w,
    kind: kind as never,
    amount,
    externalId: o.externalId,
    reference: o.reference,
    providerId: o.providerId,
  });
  const sent = {
    ...body,
    ...(o.currency ? { money: { amount, currency: o.currency } } : {}),
    ...(o.playerId ? { playerId: o.playerId } : {}),
  };
  return parseSubmit(
    sent,
    o.key ?? `${sent.providerId}:${sent.externalTransactionId}`,
  );
};
const failure = async (p: Promise<unknown>) =>
  (await p.then(
    () => undefined,
    (e: unknown) => e,
  )) as AppError | DbError;
const count = async (table: string, column: string, id: string) =>
  Number(
    (
      await (
        await app()
      ).owner.query<{ n: string }>(
        `select count(*) as n from ${table} where ${column} = $1`,
        [id],
      )
    )[0]!.n,
  );
const balanceOf = async (id: string) =>
  (
    await (
      await app()
    ).owner.query<{ balance: string; version: number }>(
      "select balance, version from wallets where id = $1",
      [id],
    )
  )[0]!;
const status = (r: SubmitResult) => [
  r.status,
  r.failureCode,
  r.balance?.amount,
  r.idempotentReplay,
];

needs("schema")(
  "BET: debits the wallet, writes the entry and the two events, and answers the balance it left",
  async () => {
    const { owner } = await app();
    const { useCase, metrics } = await build();
    const w = await wallet("100.00");
    const bet = command(w, "BET", "25.00");
    const result = await useCase.execute(bet, CTX);
    expect(status(result)).toEqual(["PROCESSED", undefined, "75.00", false]);
    expect(await balanceOf(w.id)).toEqual({ balance: "75.00", version: 2 });
    const [row] = await owner.query<{
      status: string;
      result_balance_amount: string;
      processed_at: Date;
    }>(
      "select status, result_balance_amount, processed_at from wager_transactions where id = $1",
      [result.transactionId],
    );
    expect([
      row!.status,
      row!.result_balance_amount,
      row!.processed_at instanceof Date,
    ]).toEqual(["PROCESSED", "75.00", true]);
    expect(
      (await entries(owner, w.id, "DEBIT")).map((e) => [
        e.amount,
        e.balance_before,
        e.balance_after,
        e.wallet_version,
        e.transaction_id,
      ]),
    ).toEqual([["25.00", "100.00", "75.00", 2, result.transactionId]]);
    expect(
      await eventsForTransaction(
        owner,
        "WagerTransactionProcessed",
        result.transactionId,
      ),
    ).toHaveLength(1);
    expect(
      await eventsForTransaction(
        owner,
        "WalletBalanceChanged",
        result.transactionId,
      ),
    ).toHaveLength(1);
    expect(await metrics.render()).toContain(
      'wager_transactions_total{status="PROCESSED",kind="BET"} 1',
    );
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "BET without funds: REJECTED and committed, with the balance it saw, no entry, a Rejected event, the wallet untouched",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("10.00");
    const result = await useCase.execute(command(w, "BET", "10.01"), CTX);
    expect(status(result)).toEqual([
      "REJECTED",
      "INSUFFICIENT_FUNDS",
      "10.00",
      false,
    ]);
    expect(await balanceOf(w.id)).toEqual({ balance: "10.00", version: 1 });
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(0);
    expect(
      await eventsForTransaction(
        owner,
        "WagerTransactionRejected",
        result.transactionId,
      ),
    ).toHaveLength(1);
    expect(
      await eventsForTransaction(
        owner,
        "WagerTransactionProcessed",
        result.transactionId,
      ),
    ).toHaveLength(0);
    const [row] = await owner.query<{
      status: string;
      failure_code: string;
      result_balance_amount: string;
    }>(
      "select status, failure_code, result_balance_amount from wager_transactions where id = $1",
      [result.transactionId],
    );
    expect(row).toEqual({
      status: "REJECTED",
      failure_code: "INSUFFICIENT_FUNDS",
      result_balance_amount: "10.00",
    });
  },
);

needs("schema")(
  "WIN credits; LOSS moves nothing, writes no entry and leaves the version, with a Processed event and no balance event",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("100.00");
    expect(
      status(await useCase.execute(command(w, "WIN", "30.00"), CTX)),
    ).toEqual(["PROCESSED", undefined, "130.00", false]);
    const loss = await useCase.execute(command(w, "LOSS", "10.00"), CTX);
    expect(status(loss)).toEqual(["PROCESSED", undefined, "130.00", false]);
    expect(await balanceOf(w.id)).toEqual({ balance: "130.00", version: 2 });
    expect(await entries(owner, w.id)).toHaveLength(2); // the opening and the win
    expect(
      await eventsForTransaction(
        owner,
        "WagerTransactionProcessed",
        loss.transactionId,
      ),
    ).toHaveLength(1);
    expect(
      await eventsForTransaction(
        owner,
        "WalletBalanceChanged",
        loss.transactionId,
      ),
    ).toHaveLength(0);
    const lossEvent = (
      await eventsForTransaction(
        owner,
        "WagerTransactionProcessed",
        loss.transactionId,
      )
    )[0] as {
      payload: { data: { walletVersion: number; balance: { amount: string } } };
    };
    expect([
      lossEvent.payload.data.walletVersion,
      lossEvent.payload.data.balance.amount,
    ]).toEqual([2, "130.00"]);
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "REFUND of a BET credits it, also when the BET has a WIN; ROLLBACK of a BET, a WIN and a REFUND each go the inverse way",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("100.00");
    const bet = command(w, "BET", "10.00");
    await useCase.execute(bet, CTX);
    await useCase.execute(
      command(w, "WIN", "50.00", { reference: bet.externalTransactionId }),
      CTX,
    ); // 140.00
    expect(
      status(
        await useCase.execute(
          command(w, "REFUND", "10.00", {
            reference: bet.externalTransactionId,
          }),
          CTX,
        ),
      ),
    ).toEqual(["PROCESSED", undefined, "150.00", false]); // REFUND after WIN is accepted

    const w2 = await wallet("100.00");
    const bet2 = command(w2, "BET", "10.00");
    await useCase.execute(bet2, CTX); // 90.00
    expect(
      status(
        await useCase.execute(
          command(w2, "ROLLBACK", "10.00", {
            reference: bet2.externalTransactionId,
          }),
          CTX,
        ),
      ),
    ).toEqual(["PROCESSED", undefined, "100.00", false]); // credit

    const w3 = await wallet("100.00");
    const win = command(w3, "WIN", "30.00");
    await useCase.execute(win, CTX); // 130.00
    expect(
      status(
        await useCase.execute(
          command(w3, "ROLLBACK", "30.00", {
            reference: win.externalTransactionId,
          }),
          CTX,
        ),
      ),
    ).toEqual(["PROCESSED", undefined, "100.00", false]); // debit

    const w4 = await wallet("100.00");
    const bet4 = command(w4, "BET", "10.00");
    const refund4 = command(w4, "REFUND", "10.00", {
      reference: bet4.externalTransactionId,
    });
    await useCase.execute(bet4, CTX);
    await useCase.execute(refund4, CTX); // 100.00
    expect(
      status(
        await useCase.execute(
          command(w4, "ROLLBACK", "10.00", {
            reference: refund4.externalTransactionId,
          }),
          CTX,
        ),
      ),
    ).toEqual(["PROCESSED", undefined, "90.00", false]); // the refund taken back: a debit
    expect((await entries(owner, w4.id, "DEBIT")).map((e) => e.amount)).toEqual(
      ["10.00", "10.00"],
    );
    await assertSystemConsistent(owner);
  },
);

needs("schema")(
  "BET, REFUND, ROLLBACK of the BET: the third is REJECTED ALREADY_REVERSED and the balance is as the refund left it",
  async () => {
    const { useCase } = await build();
    const w = await wallet("100.00");
    const bet = command(w, "BET", "25.00");
    await useCase.execute(bet, CTX);
    await useCase.execute(
      command(w, "REFUND", "25.00", { reference: bet.externalTransactionId }),
      CTX,
    );
    const rollback = await useCase.execute(
      command(w, "ROLLBACK", "25.00", { reference: bet.externalTransactionId }),
      CTX,
    );
    expect(status(rollback)).toEqual([
      "REJECTED",
      "ALREADY_REVERSED",
      "100.00",
      false,
    ]);
    expect((await balanceOf(w.id)).balance).toBe("100.00");
  },
);

needs("schema")(
  "two reversals of one BET at the same time, through two instances: exactly one is PROCESSED and the other ALREADY_REVERSED",
  async () => {
    const { owner } = await app();
    for (let round = 0; round < 5; round++) {
      const w = await wallet("100.00");
      const [a, b] = [(await build()).useCase, (await build()).useCase]; // two admissions: two instances, meeting at the database
      const bet = command(w, "BET", "25.00");
      await a.execute(bet, CTX);
      const [r, s] = await Promise.all([
        a.execute(
          command(w, "REFUND", "25.00", {
            reference: bet.externalTransactionId,
          }),
          CTX,
        ),
        b.execute(
          command(w, "ROLLBACK", "25.00", {
            reference: bet.externalTransactionId,
          }),
          CTX,
        ),
      ]);
      expect([r.status, s.status].sort()).toEqual(["PROCESSED", "REJECTED"]);
      expect([r, s].find((x) => x.status === "REJECTED")!.failureCode).toBe(
        "ALREADY_REVERSED",
      );
      expect((await balanceOf(w.id)).balance).toBe("100.00");
      await assertWalletConsistent(owner, w.id);
    }
  },
);

needs("schema")(
  "a wallet that is not there is WALLET_NOT_FOUND (422), nothing is stored, and the key is still free",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const ghost = { id: uuid(), playerId: uuid() };
    const bet = command(ghost, "BET", "5.00");
    const error = (await failure(useCase.execute(bet, CTX))) as AppError;
    expect([error.name, error.code, error.status]).toEqual([
      "AppError",
      "WALLET_NOT_FOUND",
      422,
    ]);
    expect(
      await count(
        "wager_transactions",
        "external_transaction_id",
        bet.externalTransactionId,
      ),
    ).toBe(0);
    await insertWallet(owner, { id: ghost.id, playerId: ghost.playerId }); // the wallet comes to exist
    expect(status(await useCase.execute(bet, CTX))).toEqual([
      "REJECTED",
      "INSUFFICIENT_FUNDS",
      "0.00",
      false,
    ]); // the same key is a new request, not a replay
  },
);

needs("schema")(
  "the wrong player and another currency are REJECTED and persisted, and the replay of the currency case answers in the currency of the wallet",
  async () => {
    const { useCase } = await build();
    const w = await wallet("100.00");
    expect(
      status(
        await useCase.execute(
          command(w, "BET", "5.00", { playerId: uuid() }),
          CTX,
        ),
      ),
    ).toEqual(["REJECTED", "PLAYER_WALLET_MISMATCH", "100.00", false]);
    const usd = command(w, "BET", "5.00", { currency: "USD" });
    const first = await useCase.execute(usd, CTX);
    expect(status(first)).toEqual([
      "REJECTED",
      "CURRENCY_MISMATCH",
      "100.00",
      false,
    ]);
    const replay = await useCase.execute(usd, CTX);
    expect([
      replay.transactionId,
      ...status(replay),
      replay.balance?.currency,
    ]).toEqual([
      first.transactionId,
      "REJECTED",
      "CURRENCY_MISMATCH",
      "100.00",
      true,
      "BRL",
    ]);
  },
);

needs("schema")(
  "a replay answers what was stored and writes nothing, for PROCESSED, REJECTED and PENDING_REFERENCE alike",
  async () => {
    const { owner } = await app();
    const { useCase, metrics } = await build();
    const w = await wallet("100.00");
    const tracked = async () => [
      await count("wager_transactions", "wallet_id", w.id),
      await count("wallet_ledger_entries", "wallet_id", w.id),
      await count("outbox_messages", "aggregate_id", w.id),
    ];
    for (const cmd of [
      command(w, "BET", "10.00"),
      command(w, "BET", "5000.00"),
      command(w, "REFUND", "1.00", { reference: "not-yet" }),
    ]) {
      const first = await useCase.execute(cmd, CTX);
      const before = await tracked();
      const replay = await useCase.execute(cmd, CTX);
      expect(replay).toEqual({ ...first, idempotentReplay: true });
      expect(await tracked()).toEqual(before);
    }
    expect(await metrics.render()).toContain("idempotent_replays_total 3");
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "the conflicts: the same key with another request, the same external id under another key, a key and an external id of two different transactions",
  async () => {
    const { useCase, metrics } = await build();
    const w = await wallet("100.00");
    const a = command(w, "BET", "10.00");
    await useCase.execute(a, CTX);
    const sameKeyOtherAmount = parseSubmit(
      {
        ...wagerBody({
          wallet: w,
          kind: "BET",
          amount: "11.00",
          externalId: a.externalTransactionId,
        }),
      },
      a.idempotencyKey,
    );
    expect(
      ((await failure(useCase.execute(sameKeyOtherAmount, CTX))) as AppError)
        .code,
    ).toBe("IDEMPOTENCY_CONFLICT");
    const sameExternalOtherKey = parseSubmit(
      wagerBody({
        wallet: w,
        kind: "BET",
        amount: "10.00",
        externalId: a.externalTransactionId,
      }),
      "another-key",
    );
    expect(
      ((await failure(useCase.execute(sameExternalOtherKey, CTX))) as AppError)
        .code,
    ).toBe("EXTERNAL_TRANSACTION_CONFLICT");
    const b = command(w, "BET", "5.00");
    await useCase.execute(b, CTX);
    const crossed = parseSubmit(
      wagerBody({
        wallet: w,
        kind: "BET",
        amount: "10.00",
        externalId: b.externalTransactionId,
      }),
      a.idempotencyKey,
    );
    expect(
      ((await failure(useCase.execute(crossed, CTX))) as AppError).code,
    ).toBe("IDEMPOTENCY_CONFLICT");
    expect(await metrics.render()).toContain("idempotency_conflicts_total 3");
    expect((await balanceOf(w.id)).balance).toBe("85.00"); // none of them did anything
  },
);

needs("schema")(
  "a REFUND with no BET waits: PENDING_REFERENCE with its deadline and its next look, one event, no balance in the answer",
  async () => {
    const { owner } = await app();
    const now = new Date("2026-11-29T10:00:00.000Z");
    const { useCase } = await build({ clock: { now: () => now } });
    const w = await wallet("100.00");
    const refund = command(w, "REFUND", "25.00", {
      reference: "bet-that-has-not-come",
    });
    const result = await useCase.execute(refund, CTX);
    expect(result).toEqual({
      transactionId: expect.any(String),
      status: "PENDING_REFERENCE",
      idempotentReplay: false,
    });
    const [row] = await owner.query<{
      status: string;
      expires_at: Date;
      next_attempt_at: Date;
      attempts: number;
      result_balance_amount: string | null;
    }>(
      "select status, expires_at, next_attempt_at, attempts, result_balance_amount from wager_transactions where id = $1",
      [result.transactionId],
    );
    expect([
      row!.status,
      row!.expires_at,
      row!.next_attempt_at,
      row!.attempts,
      row!.result_balance_amount,
    ]).toEqual([
      "PENDING_REFERENCE",
      new Date("2026-11-29T11:00:00.000Z"),
      new Date("2026-11-29T10:00:01.000Z"),
      0,
      null,
    ]);
    expect(
      await eventsForTransaction(
        owner,
        "WagerTransactionPendingReference",
        result.transactionId,
      ),
    ).toHaveLength(1);
    expect((await balanceOf(w.id)).version).toBe(1);
  },
);

// the failures are injected with real objects of the database: a trigger that refuses with a code the service does not know
for (const table of ["outbox_messages", "wallet_ledger_entries", "wallets"]) {
  needs("schema")(
    `atomicity: when ${table} refuses, nothing of the request is left (no transaction, no entry, no event, the wallet unchanged), and the same request works afterwards`,
    async () => {
      const { owner } = await app();
      const { useCase } = await build();
      const w = await wallet("100.00");
      const bet = command(w, "BET", "10.00");
      await owner.query(
        `create or replace function test_refuse() returns trigger language plpgsql as $$ begin raise exception 'refused for the test' using errcode = 'ZZ999'; end $$`,
      );
      await owner.query(
        `create trigger test_refuse before insert or update on ${table} for each row execute function test_refuse()`,
      );
      try {
        const error = (await failure(useCase.execute(bet, CTX))) as DbError;
        expect([error.name, error.sqlstate, error.kind]).toEqual([
          "DbError",
          "ZZ999",
          "UNKNOWN",
        ]);
      } finally {
        await owner.query(`drop trigger test_refuse on ${table}`);
      }
      expect(
        await count(
          "wager_transactions",
          "external_transaction_id",
          bet.externalTransactionId,
        ),
      ).toBe(0);
      expect(await entries(owner, w.id, "DEBIT")).toHaveLength(0);
      expect(await count("outbox_messages", "aggregate_id", w.id)).toBe(2); // only the two of the opening
      expect(await balanceOf(w.id)).toEqual({ balance: "100.00", version: 1 });
      expect(status(await useCase.execute(bet, CTX))).toEqual([
        "PROCESSED",
        undefined,
        "90.00",
        false,
      ]);
    },
  );
}

// A trigger may silently suppress a write instead of raising SQLSTATE. Each grouped write must prove its expected effect before COMMIT.
for (const table of [
  "wager_transactions",
  "wallet_ledger_entries",
  "wallets",
  "outbox_messages",
]) {
  needs("schema")(
    `grouped finalizer: a suppressed write to ${table} rolls back all effects and persists FAILED`,
    async () => {
      const { owner } = await app();
      const { useCase } = await build();
      const w = await wallet("100.00");
      const bet = command(w, "BET", "10.00");
      // For outbox, suppress just one of the two events: a partial insert is also an invariant violation.
      const condition =
        table === "outbox_messages"
          ? "if new.event_type <> 'WalletBalanceChanged' then return new; end if;"
          : "";
      await owner.query(
        `create or replace function test_skip_write() returns trigger language plpgsql as $$ begin ${condition} return null; end $$`,
      );
      await owner.query(
        `create trigger test_skip_write before ${table === "wager_transactions" || table === "wallets" ? "update" : "insert"} on ${table} for each row execute function test_skip_write()`,
      );
      try {
        const error = (await failure(useCase.execute(bet, CTX))) as AppError;
        expect([error.code, error.status]).toEqual([
          "INTERNAL_INVARIANT_VIOLATION",
          500,
        ]);
      } finally {
        await owner.query(`drop trigger test_skip_write on ${table}`);
      }
      expect(await balanceOf(w.id)).toEqual({ balance: "100.00", version: 1 });
      expect(await entries(owner, w.id, "DEBIT")).toHaveLength(0);
      expect(await count("outbox_messages", "aggregate_id", w.id)).toBe(2); // only the two events of the opening
      const [row] = await owner.query<{ status: string }>(
        "select status from wager_transactions where wallet_id = $1 and external_transaction_id = $2",
        [w.id, bet.externalTransactionId],
      );
      expect(row?.status).toBe("FAILED");
      await assertWalletConsistent(owner, w.id);
    },
  );
}

needs("schema")(
  "a bug of ours that the schema catches (the wallet is not updated) ends as FAILED: 500, a FAILED row, the same 500 on replay, the wallet intact",
  async () => {
    const { owner } = await app();
    class SkipsTheUpdate extends WalletRepository {
      override updateBalanceStatement(w: Wallet, expectedVersion: number) {
        // Touch one row without moving its money: the deferred schema check must still reject the inconsistent ledger at COMMIT.
        return {
          ...super.updateBalanceStatement(w, expectedVersion),
          sql: "update wallets set updated_at = updated_at where id = ?",
          params: [w.id],
        };
      }
    }
    const { useCase } = await build({ wallets: new SkipsTheUpdate() });
    const w = await wallet("100.00");
    const bet = command(w, "BET", "10.00");
    const first = (await failure(useCase.execute(bet, CTX))) as AppError;
    expect([first.name, first.code, first.status, first.retryable]).toEqual([
      "AppError",
      "INTERNAL_INVARIANT_VIOLATION",
      500,
      false,
    ]);
    const [row] = await owner.query<{ status: string; failure_code: string }>(
      "select status, failure_code from wager_transactions where wallet_id = $1 and external_transaction_id = $2",
      [w.id, bet.externalTransactionId],
    );
    expect(row).toEqual({
      status: "FAILED",
      failure_code: "INTERNAL_INVARIANT_VIOLATION",
    });
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(0);
    expect(await balanceOf(w.id)).toEqual({ balance: "100.00", version: 1 });
    const again = (await failure(useCase.execute(bet, CTX))) as AppError; // the replay of a FAILED transaction is the same 500
    expect([again.code, again.status]).toEqual([
      "INTERNAL_INVARIANT_VIOLATION",
      500,
    ]);
  },
);

needs("schema")(
  "a lock that does not come is a LOCK_TIMEOUT after the time of the lock, counted, and the request left nothing",
  async () => {
    const { owner, url } = await app();
    const { useCase, metrics } = await build();
    const w = await wallet("100.00");
    const held = await holdRowLock(url, "wallets", w.id);
    const bet = command(w, "BET", "10.00");
    try {
      const started = performance.now();
      const error = (await failure(useCase.execute(bet, CTX))) as DbError;
      expect([error.kind, error.sqlstate]).toEqual(["LOCK_TIMEOUT", "55P03"]);
      expect(performance.now() - started).toBeGreaterThanOrEqual(400);
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      await held.release();
    }
    expect(await metrics.render()).toContain("wallet_lock_timeouts_total 1");
    expect(
      await count(
        "wager_transactions",
        "external_transaction_id",
        bet.externalTransactionId,
      ),
    ).toBe(0);
    expect(status(await useCase.execute(bet, CTX))).toEqual([
      "PROCESSED",
      undefined,
      "90.00",
      false,
    ]);
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "the events of one wallet are all in the outbox in the order they happened, each with the version of the wallet it left",
  async () => {
    const { owner } = await app();
    const { useCase } = await build();
    const w = await wallet("100.00");
    for (const amount of ["1.00", "2.00", "3.00"])
      await useCase.execute(command(w, "BET", amount), CTX);
    const versions = (await eventsOfType(owner, "WalletBalanceChanged"))
      .filter((e) => (e as { aggregate_id: string }).aggregate_id === w.id)
      .map(
        (e) =>
          (e as { payload: { data: { walletVersion: number } } }).payload.data
            .walletVersion,
      );
    expect(versions).toEqual([1, 2, 3, 4]); // the opening and the three bets
  },
);
