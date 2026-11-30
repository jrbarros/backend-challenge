// What the tests of the worker stand on: the app's own database (runtime role, in this process), the use case built over it, and the small
// reads and writes that arrange a pending transaction or look at it. One harness per test file: it registers the closing of its database.
import { InboxRepository } from "../../../src/modules/messaging/infrastructure/inbox.repository";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { CreateWallet } from "../../../src/modules/wallet/application/create-wallet";
import { LedgerRepository } from "../../../src/modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../../../src/modules/wallet/infrastructure/wallet.repository";
import { ProcessWagerTransaction } from "../../../src/modules/wagering/application/process-wager-transaction";
import { WalletAdmission } from "../../../src/modules/wagering/application/wallet-admission";
import {
  parseSubmit,
  type SubmitCommand,
} from "../../../src/modules/wagering/http/wagering.schemas";
import { PendingRepository } from "../../../src/modules/wagering/infrastructure/pending.repository";
import { TransactionRepository } from "../../../src/modules/wagering/infrastructure/transaction.repository";
import { Money } from "../../../src/shared/domain/money";
import { systemClock, uuidV7 } from "../../../src/shared/ports";
import { configureLogger } from "../../../src/shared/logger";
import { useAppDb } from "../../support/app-db";
import { type WagerKind, uuid, wagerBody } from "../../support/builders";

export type W = { id: string; playerId: string };
export const CTX = {
  correlationId: "corr-test",
  source: { type: "HTTP" as const },
};

export function useWorkerHarness(options: Parameters<typeof useAppDb>[0] = {}) {
  configureLogger({ level: "silent", instanceId: "worker-test" }); // the use case and the worker say what they do, and here nobody reads it
  const app = useAppDb(options);
  const repos = {
    wallets: new WalletRepository(),
    ledger: new LedgerRepository(),
    transactions: new TransactionRepository(),
    outbox: new OutboxRepository(),
    inbox: new InboxRepository(),
  };
  const pending = new PendingRepository();

  async function build(
    overrides: Partial<
      ConstructorParameters<typeof ProcessWagerTransaction>[0]
    > = {},
  ) {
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
      timings: {
        ttlMs: 3_600_000,
        backoffBaseMs: 1_000,
        backoffCapMs: 300_000,
      },
      rng: () => 1,
      ...overrides,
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
  // External ids are the provider's and are unique per provider, so each test namespaces them by its wallet (or by a tag it passes, when several
  // wallets must cite the same reference): a test names 'r1' and 'b1', and they are still its own.
  const command = (
    w: W,
    kind: WagerKind,
    amount: string,
    o: {
      externalId: string;
      reference?: string;
      providerId?: string;
      ns?: string;
    },
  ): SubmitCommand => {
    const ns = o.ns ?? w.id.slice(-8);
    const externalId = `${o.externalId}-${ns}`;
    return parseSubmit(
      {
        ...wagerBody({
          wallet: w,
          kind: kind as never,
          amount,
          externalId,
          reference:
            o.reference === undefined ? undefined : `${o.reference}-${ns}`,
          providerId: o.providerId,
        }),
      },
      `${o.providerId ?? "provider-a"}:${externalId}`,
    );
  };
  const row = async (id: string) =>
    (
      await (
        await app()
      ).owner.query<{
        status: string;
        failure_code: string | null;
        attempts: number;
        reference_transaction_id: string | null;
        due: boolean;
        wait_ms: number;
        expired: boolean;
      }>(
        `select status, failure_code, attempts, reference_transaction_id, next_attempt_at <= now() as due, extract(epoch from next_attempt_at - now())::float8 * 1000 as wait_ms, expires_at < now() as expired from wager_transactions where id = $1`,
        [id],
      )
    )[0]!;
  const later = async (id: string, ms: number) =>
    (await app()).owner.query(
      `update wager_transactions set next_attempt_at = now() + ($2 * interval '1 millisecond') where id = $1`,
      [id, ms],
    );
  const expireNow = async (id: string) =>
    (await app()).owner.query(
      `update wager_transactions set expires_at = now() - interval '1 second' where id = $1`,
      [id],
    );
  // The claim of ONE row, as the worker's would be (the lease pushed ahead, the new look returned as the mark): claimDue takes every row that is due,
  // which in a test that arranges several rows would lease the ones it is not about. The first test uses claimDue itself.
  async function claimed(id: string) {
    const { owner } = await app();
    const [r] = await owner.query<{ ms: number }>(
      `update wager_transactions set next_attempt_at = now() + interval '30 seconds' where id = $1 and status = 'PENDING_REFERENCE' and next_attempt_at <= now() returning (extract(epoch from next_attempt_at) * 1000)::float8 as ms`,
      [id],
    );
    if (!r) throw new Error(`transaction ${id} was not due`);
    return { id, leaseMark: new Date(r.ms) };
  }
  const resolve = async (useCase: ProcessWagerTransaction, id: string) =>
    useCase.resolvePending({
      transactionId: id,
      leaseMark: (await claimed(id)).leaseMark,
      correlationId: "worker",
    });
  const balanceOf = async (id: string) =>
    (
      await (
        await app()
      ).owner.query<{ balance: string }>(
        "select balance from wallets where id = $1",
        [id],
      )
    )[0]!.balance;

  // Every pending row that exists is pushed a day ahead: a test that runs a pass of the worker must meet only the rows it arranged itself.
  const quiet = async () =>
    (await app()).owner.query(
      `update wager_transactions set next_attempt_at = now() + interval '1 day' where status = 'PENDING_REFERENCE'`,
    );
  return {
    app,
    repos,
    pending,
    build,
    wallet,
    command,
    row,
    later,
    expireNow,
    claimed,
    resolve,
    balanceOf,
    quiet,
  };
}
