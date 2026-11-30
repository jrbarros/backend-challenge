// The failure hooks of the contract (plan 5, task 3): they exist only under NODE_ENV=test (A-7), and the one inside the financial transaction
// leaves nothing behind (I-2.3). The two crash hooks are proven by the specs that kill a process (plans 5 and 6).
import { expect } from "bun:test";
import { InboxRepository } from "../../../src/modules/messaging/infrastructure/inbox.repository";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { parseCommandMessage } from "../../../src/modules/messaging/application/command-message";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { ProcessWagerTransaction } from "../../../src/modules/wagering/application/process-wager-transaction";
import { WalletAdmission } from "../../../src/modules/wagering/application/wallet-admission";
import { parseSubmit } from "../../../src/modules/wagering/http/wagering.schemas";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { Money } from "../../../src/shared/domain/money";
import {
  FaultInjector,
  InjectedFault,
} from "../../../src/shared/fault-injector";
import { systemClock, uuidV7 } from "../../../src/shared/ports";
import { useAppDb } from "../../support/app-db";
import { uuid, wagerBody, wagerMessage } from "../../support/builders";
import { needs } from "../../support/caps";
import { assertWalletConsistent } from "../../support/invariants";
import { APP_ENTRY } from "../../concurrency/_setup";

const app = useAppDb();
const repos = {
  wallets: new WalletRepository(),
  ledger: new LedgerRepository(),
  transactions: new TransactionRepository(),
  outbox: new OutboxRepository(),
  inbox: new InboxRepository(),
};

async function useCase(faults?: FaultInjector) {
  const { db } = await app();
  return new ProcessWagerTransaction({
    db,
    metrics: new AppMetrics(),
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
    faults,
  });
}
async function wallet() {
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
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    },
    { correlationId: "seed" },
  );
}
const rowsOf = async (walletId: string) => {
  const { owner } = await app();
  const n = async (sql: string) =>
    Number((await owner.query<{ n: string }>(sql, [walletId]))[0]!.n);
  return {
    transactions: await n(
      `select count(*) as n from wager_transactions where wallet_id = $1 and kind <> 'OPENING'`,
    ),
    ledger: await n(
      `select count(*) as n from wallet_ledger_entries where wallet_id = $1 and direction = 'DEBIT'`,
    ),
    events: await n(
      `select count(*) as n from outbox_messages where aggregate_id = $1 and event_type <> 'WalletBalanceChanged' and payload->'data'->>'kind' is distinct from 'OPENING'`,
    ),
    inbox: await n(
      `select count(*) as n from inbox_messages where message_id like 'msg-fault-%' and message_id like '%' || substr($1, 1, 8)`,
    ),
    balance: Number(
      (
        await owner.query<{ balance: string }>(
          "select balance from wallets where id = $1",
          [walletId],
        )
      )[0]!.balance,
    ),
  };
};

// A-7: the hook must not exist in a deployment. The configuration refuses it before anything starts.
needs("health")(
  "A-7: with NODE_ENV=production and FAULT_INJECTION set the process exits 1 within 3 s, with a message that names FAULT_INJECTION",
  async () => {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "production",
      FAULT_INJECTION: "fail_before_commit",
      DATABASE_URL: "postgres://app:secret@127.0.0.1:1/none",
      APP_ROLES: "http",
      PORT: "0",
      INSTANCE_ID: "a7",
    };
    const proc = Bun.spawn([process.execPath, APP_ENTRY], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const started = performance.now();
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect([
      code,
      performance.now() - started < 3_000,
      err.includes("FAULT_INJECTION"),
      err.includes("secret"),
    ]).toEqual([1, true, true, false]);
  },
);

// I-2.3: a failure right before the commit leaves nothing: not the transaction, not the entry, not the inbox row, not the events, not the balance.
needs("submit")(
  "I-2.3: with fail_before_commit a BET rejects with InjectedFault and leaves no transaction, entry, inbox row or event, and the wallet as it was",
  async () => {
    const w = await wallet();
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const before = await rowsOf(w.id);
    const faulty = await useCase(
      new FaultInjector({ point: "fail_before_commit", nodeEnv: "test" }),
    );
    await expect(
      faulty.execute(parseSubmit(body, "k-http"), {
        correlationId: "c",
        source: { type: "HTTP" },
      }),
    ).rejects.toBeInstanceOf(InjectedFault);
    const messageId = `msg-fault-${w.id.slice(0, 8)}`;
    const { cmd, envelopeHash } = parseCommandMessage(
      JSON.stringify(wagerMessage(body, { messageId, key: "k-queue" })),
    );
    await expect(
      faulty.execute(cmd, {
        correlationId: messageId,
        source: {
          type: "SQS",
          consumerName: "wager-commands",
          messageId,
          envelopeHash,
        },
      }),
    ).rejects.toBeInstanceOf(InjectedFault);
    expect(await rowsOf(w.id)).toEqual(before);
    expect(before).toEqual({
      transactions: 0,
      ledger: 0,
      events: 0,
      inbox: 0,
      balance: 100,
    });
    await assertWalletConsistent((await app()).owner, w.id);
  },
);

needs("submit")(
  "I-2.3: without the hook the same BET succeeds, and with the hook set to another point it does too",
  async () => {
    const w = await wallet();
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const other = await useCase(
      new FaultInjector({
        point: "crash_after_send_before_mark",
        nodeEnv: "test",
      }),
    ); // the publisher's point: this use case never hits it
    const result = await other.execute(parseSubmit(body, "k-1"), {
      correlationId: "c",
      source: { type: "HTTP" },
    });
    expect([result.status, result.balance?.amount]).toEqual([
      "PROCESSED",
      "75.00",
    ]);
    const plain = await useCase();
    const again = await plain.execute(parseSubmit(body, "k-1"), {
      correlationId: "c",
      source: { type: "HTTP" },
    });
    expect([again.idempotentReplay, again.transactionId]).toEqual([
      true,
      result.transactionId,
    ]);
    const second = await plain.execute(
      parseSubmit(
        wagerBody({ wallet: w, kind: "BET", amount: "25.00" }),
        "k-2",
      ),
      { correlationId: "c", source: { type: "HTTP" } },
    );
    expect(second.balance?.amount).toBe("50.00");
  },
);
