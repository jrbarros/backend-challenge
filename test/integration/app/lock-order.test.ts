// The order of the statements the service really issues (A-3, the half that needs the application), and the duplicate that arrives while its
// winner is still open (A-4). The SQL half of the proof, with no application, is in test/integration/schema/lock-order.test.ts.
import { expect } from "bun:test";
import type { Client } from "pg";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { InboxRepository } from "../../../src/modules/messaging/infrastructure/inbox.repository";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { WalletLedgerEntry } from "../../../src/modules/wallet/domain/ledger-entry";
import { ProcessWagerTransaction } from "../../../src/modules/wagering/application/process-wager-transaction";
import { WalletAdmission } from "../../../src/modules/wagering/application/wallet-admission";
import { WagerTransaction } from "../../../src/modules/wagering/domain/wager-transaction";
import {
  type SubmitCommand,
  parseSubmit,
} from "../../../src/modules/wagering/http/wagering.schemas";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { Money } from "../../../src/shared/domain/money";
import { AppError } from "../../../src/shared/errors";
import { systemClock, uuidV7 } from "../../../src/shared/ports";
import { needs } from "../../support/caps";
import { range, uuid, wagerBody } from "../../support/builders";
import { useAppDb } from "../../support/app-db";
import { entries } from "../../support/db-queries";
import { assertWalletConsistent } from "../../support/invariants";
import { holdsFor, pollUntil } from "../../support/poll";
import { holdRowLock } from "../../support/sql";

const app = useAppDb({ lockTimeoutMs: 3_000 });
const repos = {
  wallets: new WalletRepository(),
  ledger: new LedgerRepository(),
  transactions: new TransactionRepository(),
  outbox: new OutboxRepository(),
  inbox: new InboxRepository(),
};
const CTX = { correlationId: "corr-order", source: { type: "HTTP" as const } };

// each call is one "instance": its own admission, so two of them meet at the database
async function instance() {
  const { db } = await app();
  return new ProcessWagerTransaction({
    db,
    metrics: new AppMetrics(),
    ...repos,
    admission: new WalletAdmission({
      maxInFlight: 1,
      maxQueue: 200,
      maxWaitMs: 10_000,
    }),
    clock: systemClock,
    ids: uuidV7,
    timings: { ttlMs: 3_600_000, backoffBaseMs: 1_000, backoffCapMs: 300_000 },
    rng: () => 1,
  });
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
const bet = (
  w: { id: string; playerId: string },
  amount = "10.00",
): SubmitCommand => {
  const body = wagerBody({ wallet: w, kind: "BET", amount });
  return parseSubmit(body, `${body.providerId}:${body.externalTransactionId}`);
};

needs("schema")(
  "the wallet is locked FOR NO KEY UPDATE before the first INSERT, and the transaction starts with its timeouts",
  async () => {
    const { queries } = await app();
    const useCase = await instance();
    const w = await wallet("100.00");
    queries.length = 0;
    await useCase.execute(bet(w), CTX);
    const at = (re: RegExp) => queries.findIndex((q) => re.test(q));
    const [
      begin,
      timeouts,
      lock,
      claim,
      finalize,
      ledgerInsert,
      walletUpdate,
      outbox,
      commit,
    ] = [
      /^begin/i,
      /set_config\('lock_timeout'/,
      /from wallets where id = .* for no key update/i,
      /insert into wager_transactions/i,
      /update wager_transactions set status/i,
      /insert into wallet_ledger_entries/i,
      /update wallets set/i,
      /insert into outbox_messages/i,
      /^commit/i,
    ].map(at);
    expect(
      [
        begin,
        timeouts,
        lock,
        claim,
        finalize,
        ledgerInsert,
        walletUpdate,
        outbox,
        commit,
      ].every((i) => i >= 0),
    ).toBe(true);
    expect(
      [begin, timeouts, lock, claim].every(
        (i, k, all) => k === 0 || i > all[k - 1]!,
      ),
    ).toBe(true); // begin, set_config, the lock, then the claim
    for (const insert of queries
      .map((q, i) => (/insert into/i.test(q) ? i : -1))
      .filter((i) => i >= 0))
      expect(insert).toBeGreaterThan(lock); // nothing that refers to the wallet comes before the lock
    expect(
      queries.filter(
        (q) => /for update/i.test(q) && !/for no key update/i.test(q),
      ),
    ).toEqual([]);
    expect(commit).toBeGreaterThan(
      Math.max(finalize, ledgerInsert, walletUpdate, outbox),
    );
    expect(claim).toBeLessThan(finalize);
    expect(queries).toHaveLength(7); // lookup, begin, timeouts, lock, claim, grouped final writes, commit
  },
);

needs("schema")(
  "a replay through the shortcut issues no lock, no insert and no update: one read",
  async () => {
    const { queries } = await app();
    const useCase = await instance();
    const w = await wallet("100.00");
    const cmd = bet(w);
    await useCase.execute(cmd, CTX);
    queries.length = 0;
    const replay = await useCase.execute(cmd, CTX);
    expect(replay.idempotentReplay).toBe(true);
    expect(
      queries.filter((q) =>
        /for (no key )?update|insert into|update |delete from|begin/i.test(q),
      ),
    ).toEqual([]);
    expect(queries).toHaveLength(1);
  },
);

needs("schema")(
  "two first-time requests for one wallet, from two instances, never deadlock (20 repetitions)",
  async () => {
    const { owner } = await app();
    const [a, b] = [await instance(), await instance()];
    for (const _ of range(20)) {
      const w = await wallet("100.00");
      const results = await Promise.allSettled([
        a.execute(bet(w, "10.00"), CTX),
        b.execute(bet(w, "10.00"), CTX),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]); // no 40P01, no refusal
      expect(
        (
          await owner.query<{ balance: string }>(
            "select balance from wallets where id = $1",
            [w.id],
          )
        )[0]!.balance,
      ).toBe("80.00");
    }
  },
);

needs("schema")(
  "a replay and a conflict answer while someone else holds the wallet: neither waits for the lock",
  async () => {
    const { url } = await app();
    const useCase = await instance();
    const w = await wallet("100.00");
    const cmd = bet(w);
    await useCase.execute(cmd, CTX);
    const held = await holdRowLock(url, "wallets", w.id);
    try {
      let started = performance.now();
      const replay = await useCase.execute(cmd, CTX);
      expect([
        replay.idempotentReplay,
        performance.now() - started < 500,
      ]).toEqual([true, true]);
      started = performance.now();
      const other = parseSubmit(
        wagerBody({
          wallet: w,
          kind: "BET",
          amount: "11.00",
          externalId: cmd.externalTransactionId,
        }),
        cmd.idempotencyKey,
      );
      const error = (await useCase.execute(other, CTX).then(
        () => undefined,
        (e: unknown) => e,
      )) as AppError;
      expect([error.code, performance.now() - started < 500]).toEqual([
        "IDEMPOTENCY_CONFLICT",
        true,
      ]);
    } finally {
      await held.release();
    }
  },
);

// A-4: a winner that has done everything but commit, by hand, with the repositories
async function openWinner(
  w: { id: string; playerId: string },
  cmd: SubmitCommand,
) {
  const { db } = await app();
  let release!: (commit: boolean) => void;
  const decision = new Promise<boolean>((resolve) => (release = resolve));
  let ready!: () => void;
  const inside = new Promise<void>((resolve) => (ready = resolve));
  const finished = db.transaction(async (tx) => {
    const locked = (await repos.wallets.lockForUpdate(tx, w.id))!;
    const row = WagerTransaction.create({
      id: uuid(),
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      idempotencyKey: cmd.idempotencyKey,
      payloadHash: cmd.payloadHash,
      walletId: w.id,
      playerId: w.playerId,
      roundId: cmd.roundId,
      gameId: cmd.gameId,
      kind: "BET",
      money: cmd.money,
      createdAt: new Date(),
    });
    await repos.transactions.claim(tx, row);
    const before = locked.version;
    const moved = locked.debit(cmd.money, new Date());
    if (!moved.ok) throw new Error("the debit should fit");
    row.markProcessed(undefined, new Date());
    await repos.transactions.finalize(tx, row, {
      resultBalance: locked.balance,
    });
    await repos.ledger.insert(
      tx,
      WalletLedgerEntry.create({
        id: uuid(),
        walletId: w.id,
        transactionId: row.id,
        line: moved.line,
        createdAt: new Date(),
      }),
    );
    await repos.wallets.updateBalance(tx, locked, before);
    ready(); // everything is written and the lock is held: only the commit is missing
    if (!(await decision)) throw new Error("the winner rolls back");
    return row.id;
  });
  await inside;
  return { release, finished };
}
const settled = (p: Promise<unknown>) => {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  return () => done;
};

needs("schema")(
  "winner left open: the duplicate waits for it, and when it commits the duplicate is its replay, with one effect",
  async () => {
    const { owner } = await app();
    const useCase = await instance();
    const w = await wallet("100.00");
    const cmd = bet(w, "25.00");
    const winner = await openWinner(w, cmd);
    const duplicate = useCase.execute(cmd, CTX);
    const isDone = settled(duplicate);
    await holdsFor(() => expect(isDone()).toBe(false), {
      durationMs: 400,
      intervalMs: 50,
    }); // it waits for the lock: nothing to read yet, nothing to answer
    winner.release(true);
    const winnerId = await winner.finished;
    const result = await duplicate;
    expect([
      result.transactionId,
      result.idempotentReplay,
      result.status,
      result.balance?.amount,
    ]).toEqual([winnerId, true, "PROCESSED", "75.00"]);
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "winner rolled back: the duplicate becomes the winner, with one effect",
  async () => {
    const { owner } = await app();
    const useCase = await instance();
    const w = await wallet("100.00");
    const cmd = bet(w, "25.00");
    const winner = await openWinner(w, cmd);
    const duplicate = useCase.execute(cmd, CTX);
    const isDone = settled(duplicate);
    await holdsFor(() => expect(isDone()).toBe(false), {
      durationMs: 300,
      intervalMs: 50,
    });
    winner.release(false);
    await expect(winner.finished).rejects.toThrow("the winner rolls back");
    const result = await duplicate;
    expect([
      result.idempotentReplay,
      result.status,
      result.balance?.amount,
    ]).toEqual([false, "PROCESSED", "75.00"]);
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(1);
    await pollUntil(
      async () =>
        (
          await owner.query<{ balance: string }>(
            "select balance from wallets where id = $1",
            [w.id],
          )
        )[0]!.balance === "75.00",
      { timeoutMs: 2_000, description: "the balance" },
    );
  },
);
