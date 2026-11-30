// The write step that ends a transaction, shared by the main path (a request that has just been decided) and the worker (a pending row that was
// decided later): the row to its final status, the ledger entry and the wallet for an APPLY (they move together, the schema checks it at COMMIT),
// the events and the rescheduling of whoever waits for this transaction. APPLY groups independent writes after the lock and claim.
// Nothing here decides: the decision comes in.
import type { Tx } from "../../../database/database";
import { executeIndependentWrites } from "../../../database/sql-write";
import { invariantViolation } from "../../../database/db-error";
import type { RejectionCode } from "../../../shared/domain/failure-codes";
import type { MoneyProps } from "../../../shared/domain/money";
import type { IdGenerator } from "../../../shared/ports";
import {
  type EventContext,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "../../messaging/domain/events";
import type { OutboxRepository } from "../../messaging/infrastructure/outbox.repository";
import { WalletLedgerEntry } from "../../wallet/domain/ledger-entry";
import type { Wallet } from "../../wallet/domain/wallet";
import type { LedgerRepository } from "../../wallet/infrastructure/ledger.repository";
import type { WalletRepository } from "../../wallet/infrastructure/wallet.repository";
import type { Decision } from "../domain/settle-wager";
import type { WagerTransaction } from "../domain/wager-transaction";
import type { PendingRepository } from "../infrastructure/pending.repository";
import type { TransactionRepository } from "../infrastructure/transaction.repository";

export interface FinalizerDeps {
  transactions: TransactionRepository;
  ledger: LedgerRepository;
  wallets: WalletRepository;
  outbox: OutboxRepository;
  pending: PendingRepository;
  ids: IdGenerator;
}
export type Finalized =
  | { status: "PROCESSED"; balance: MoneyProps }
  | { status: "REJECTED"; balance: MoneyProps; failureCode: RejectionCode };
export type FinalDecision = Exclude<Decision, { action: "WAIT" }>;

export class Finalizer {
  constructor(private readonly d: FinalizerDeps) {}

  async finalize(
    tx: Tx,
    o: {
      wallet: Wallet;
      row: WagerTransaction;
      decision: FinalDecision;
      now: Date;
      correlationId: string;
    },
  ): Promise<Finalized> {
    const { wallet, row, decision, now } = o;
    const context = (): EventContext => ({
      eventId: this.d.ids.next(),
      correlationId: o.correlationId,
      causationId: row.id,
      occurredAt: now,
    });
    let result: Finalized;
    switch (decision.action) {
      case "APPLY": {
        const version = wallet.version;
        const moved =
          decision.direction === "DEBIT"
            ? wallet.debit(decision.amount, now)
            : wallet.credit(decision.amount, now);
        if (!moved.ok)
          throw invariantViolation(
            `the rule said APPLY and the wallet said ${moved.code}`,
          );
        row.markProcessed(decision.referenceTransactionId, now);
        // The wallet and the claimed row are already locked. Immediate FK targets exist, and wallet/ledger consistency is deferred to COMMIT.
        // Exclude this row from the wake-up explicitly: sibling CTEs must never update the same row, including in the pending worker path.
        await executeIndependentWrites(tx, [
          this.d.transactions.finalizeStatement(row, {
            resultBalance: wallet.balance,
          }),
          this.d.ledger.insertStatement(
            WalletLedgerEntry.create({
              id: this.d.ids.next(),
              walletId: wallet.id,
              transactionId: row.id,
              line: moved.line,
              createdAt: now,
            }),
          ),
          this.d.wallets.updateBalanceStatement(wallet, version),
          this.d.outbox.insertManyStatement([
            WagerTransactionProcessed.from(
              row,
              { balance: wallet.balance, walletVersion: wallet.version },
              context(),
            ),
            WalletBalanceChanged.from(
              { walletId: wallet.id, transactionId: row.id, line: moved.line },
              context(),
            ),
          ]),
          this.d.pending.wakeDependentsStatement({
            providerId: row.providerId,
            walletId: row.walletId,
            externalTransactionId: row.externalTransactionId,
            excludeTransactionId: row.id,
          }),
        ]);
        return { status: "PROCESSED", balance: wallet.balance.toJSON() };
      }
      case "NO_BALANCE_EFFECT": {
        row.markProcessed(decision.referenceTransactionId, now);
        await this.d.transactions.finalize(tx, row, {
          resultBalance: wallet.balance,
        });
        await this.d.outbox.insert(
          tx,
          WagerTransactionProcessed.from(
            row,
            { balance: wallet.balance, walletVersion: wallet.version },
            context(),
          ),
        );
        result = { status: "PROCESSED", balance: wallet.balance.toJSON() };
        break;
      }
      case "REJECT": {
        row.reject(decision.code, now);
        await this.d.transactions.finalize(tx, row, {
          resultBalance: wallet.balance,
        });
        await this.d.outbox.insert(
          tx,
          WagerTransactionRejected.from(
            row,
            { balance: wallet.balance },
            context(),
          ),
        );
        result = {
          status: "REJECTED",
          balance: wallet.balance.toJSON(),
          failureCode: decision.code,
        };
        break;
      }
    }
    // a transaction that ended, either way, is what some others were waiting for: they are made due now, to be decided in their own turn
    await this.d.pending.wakeDependents(tx, {
      providerId: row.providerId,
      walletId: row.walletId,
      externalTransactionId: row.externalTransactionId,
    });
    return result;
  }
}
