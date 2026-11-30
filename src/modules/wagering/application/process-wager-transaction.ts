// The use case: one financial operation, whichever door it came through. The order of what it does is the lock order of the design (DESIGN 6.3,
// ADR 0004) and is not to be rearranged:
//   1. HTTP only: look the request up without a lock. A replay or a conflict is answered here, and never waits for a wallet.
//   2. admission by wallet in memory (an optimisation: a stuck wallet does not take the process).
//   3. BEGIN, and one statement that sets the timeouts of the transaction.
//   4. the wallet row, FOR NO KEY UPDATE. Nothing that refers to the wallet is written before this: the INSERT of a row that has a foreign key
//      to it takes FOR KEY SHARE, and a FOR UPDATE that follows deadlocks two such transactions.
//   5. (queue only: the inbox, plan 5)
//   6. the claim: INSERT ... ON CONFLICT DO NOTHING with no target. Zero rows: someone has it, read it again under the lock and classify.
//   7. the decision (a pure function), 8. the writes, 9. COMMIT, and only then the answer.
// A rejection is a result that is committed, not an exception. An error of the database is told apart: a lock that did not come is a 503, a
// deadlock runs the transaction again (in Database), a violated rule of the schema is persisted as FAILED in a transaction of its own.
import { type Database, type Tx } from "../../../database/database";
import { DbError, invariantViolation } from "../../../database/db-error";
import type { RejectionCode } from "../../../shared/domain/failure-codes";
import {
  expiryOutcome,
  pendingBackoffMs,
  pendingExpiresAt,
  type PendingTimings,
  type ReferenceState,
} from "../../../shared/domain/retry-policy";
import type { MoneyProps } from "../../../shared/domain/money";
import { AppError } from "../../../shared/errors";
import type { FaultInjector } from "../../../shared/fault-injector";
import { log } from "../../../shared/logger";
import type { Clock, IdGenerator } from "../../../shared/ports";
import { classifyUniqueViolation } from "../../../shared/sqlstate";
import { WagerTransactionPendingReference } from "../../messaging/domain/events";
import type { InboxRepository } from "../../messaging/infrastructure/inbox.repository";
import type { OutboxRepository } from "../../messaging/infrastructure/outbox.repository";
import type { Wallet } from "../../wallet/domain/wallet";
import type { LedgerRepository } from "../../wallet/infrastructure/ledger.repository";
import type { WalletRepository } from "../../wallet/infrastructure/wallet.repository";
import type { SubmitCommand } from "../http/wagering.schemas";
import { classifyIdempotency } from "../domain/idempotency";
import {
  type Decision,
  type Reference,
  settleWager,
} from "../domain/settle-wager";
import {
  type SubmittedKind,
  WagerTransaction,
} from "../domain/wager-transaction";
import { PendingRepository } from "../infrastructure/pending.repository";
import type {
  StoredRow,
  TransactionRepository,
} from "../infrastructure/transaction.repository";
import type { AppMetrics } from "../../observability/metrics";
import { type FinalDecision, Finalizer } from "./finalize";
import type { WalletAdmission } from "./wallet-admission";

export type SubmitSource =
  | { type: "HTTP" }
  | {
      type: "SQS";
      consumerName: string;
      messageId: string;
      envelopeHash: string;
    };

export interface SubmitResult {
  transactionId: string;
  status: "PROCESSED" | "REJECTED" | "PENDING_REFERENCE";
  failureCode?: RejectionCode;
  balance?: MoneyProps; // absent while the transaction waits for its reference: it has not seen a balance yet
  idempotentReplay: boolean;
}

export type PendingOutcome = "PROCESSED" | "REJECTED" | "WAITING" | "GAVE_UP";

export interface ProcessDeps {
  db: Database;
  admission: WalletAdmission;
  wallets: WalletRepository;
  ledger: LedgerRepository;
  transactions: TransactionRepository;
  outbox: OutboxRepository;
  inbox: InboxRepository;
  pending?: PendingRepository; // the wake-up and the worker; stateless, so a default is made when it is not given
  metrics: AppMetrics;
  clock: Clock;
  ids: IdGenerator;
  timings: PendingTimings;
  rng?: () => number;
  faults?: FaultInjector; // the hook inside the transaction, in tests only
}

const OUTCOME_EVENT = {
  PROCESSED: "transaction_processed",
  REJECTED: "transaction_rejected",
  PENDING_REFERENCE: "transaction_pending_reference",
} as const;

export class ProcessWagerTransaction {
  private readonly pending: PendingRepository;
  private readonly finalizer: Finalizer;

  constructor(private readonly d: ProcessDeps) {
    this.pending = d.pending ?? new PendingRepository();
    this.finalizer = new Finalizer({
      transactions: d.transactions,
      ledger: d.ledger,
      wallets: d.wallets,
      outbox: d.outbox,
      pending: this.pending,
      ids: d.ids,
    });
  }

  async execute(
    cmd: SubmitCommand,
    ctx: { correlationId: string; source: SubmitSource },
  ): Promise<SubmitResult> {
    const started = performance.now();
    try {
      // HTTP answers a replay or a conflict without waiting for the wallet; the queue has no such shortcut, its first read is under the lock
      const answered =
        ctx.source.type === "HTTP" ? await this.shortcut(cmd) : undefined;
      const result =
        answered ??
        (await this.d.admission.run(cmd.walletId, () =>
          this.run(cmd, ctx, false),
        ));
      if (result.idempotentReplay) this.d.metrics.replay();
      else this.d.metrics.transaction(result.status, cmd.kind);
      // what happened, by ids and code only: no amount, no balance, no player (the log contract)
      log.info({
        event: result.idempotentReplay
          ? "transaction_replayed"
          : OUTCOME_EVENT[result.status],
        transactionId: result.transactionId,
        walletId: cmd.walletId,
        providerId: cmd.providerId,
        errorCode: result.failureCode,
        durationMs: Math.round(performance.now() - started),
        correlationId: ctx.correlationId,
      });
      return result;
    } catch (error) {
      if (
        error instanceof AppError &&
        (error.code === "IDEMPOTENCY_CONFLICT" ||
          error.code === "EXTERNAL_TRANSACTION_CONFLICT")
      )
        this.d.metrics.conflict();
      throw error;
    }
  }

  // The worker's turn on one pending row: a transaction of its own, in the order of the main path (the wallet, then the row, which is read again:
  // another worker may have taken it, or something may have finished it). The reference is judged before the deadline; only a reference that is
  // absent, or still waiting itself, is held against the row once the time is up. Time here is the database's. Returns how it ended.
  async resolvePending(o: {
    transactionId: string;
    leaseMark: Date;
    correlationId: string;
  }): Promise<PendingOutcome> {
    const [owner] = await this.d.db.query<{ wallet_id: string }>(
      "select wallet_id from wager_transactions where id = ?",
      [o.transactionId],
    );
    if (!owner) return "GAVE_UP";
    let outcome: PendingOutcome = "GAVE_UP"; // what a look that throws is counted as, too: nothing was written and the row comes back by its lease
    try {
      outcome = await this.d.admission.run(owner.wallet_id, () =>
        this.d.db.transaction((tx) =>
          this.resolveUnderLock(tx, o, owner.wallet_id),
        ),
      );
    } catch (error) {
      // a wallet with too much waiting: this row is skipped, its lease ends or a wake-up makes it due again
      if (!(error instanceof AppError && error.code === "WALLET_BUSY"))
        throw error;
    } finally {
      this.d.metrics.pendingResolved(outcome);
    }
    return outcome;
  }

  private async resolveUnderLock(
    tx: Tx,
    o: { transactionId: string; leaseMark: Date; correlationId: string },
    walletId: string,
  ): Promise<PendingOutcome> {
    const wallet = await this.d.wallets.lockForUpdate(tx, walletId);
    if (!wallet) return "GAVE_UP";
    const pending = await this.pending.lockRow(
      tx,
      o.transactionId,
      o.leaseMark,
    );
    if (
      !pending ||
      pending.status !== "PENDING_REFERENCE" ||
      !pending.leaseMarkMatches
    )
      return "GAVE_UP"; // finished, or taken by another: nothing is written
    const [{ now_ms: nowMs }] = await tx.query<{ now_ms: number }>(
      "select (extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms",
    ); // the database's time as it is now, after the wait for the lock; the ORM driver returns timestamps as text
    const databaseNow = new Date(nowMs);
    const reference = await this.d.transactions.findReference(
      tx,
      pending.providerId,
      pending.referenceExternalTransactionId,
    );
    const state: ReferenceState = !reference
      ? "ABSENT"
      : reference.status === "PENDING" ||
          reference.status === "PENDING_REFERENCE"
        ? "NON_TERMINAL"
        : "TERMINAL";
    const row = WagerTransaction.rehydrate(pending);
    const now = this.d.clock.now();
    const finish = async (decision: FinalDecision): Promise<PendingOutcome> => {
      const done = await this.finalizer.finalize(tx, {
        wallet,
        row,
        decision,
        now,
        correlationId: o.correlationId,
      });
      return done.status;
    };
    const keepWaiting = async (): Promise<PendingOutcome> => {
      const attempts = pending.attempts + 1;
      await this.pending.scheduleNext(tx, pending.id, {
        attempts,
        nextAttemptAt: new Date(
          databaseNow.getTime() +
            pendingBackoffMs(
              attempts,
              this.d.timings,
              this.d.rng ?? Math.random,
            ),
        ),
      });
      return "WAITING";
    };
    switch (expiryOutcome(databaseNow, pending.expiresAt, state)) {
      case "KEEP_WAITING":
        return keepWaiting();
      case "REJECT_NOT_FOUND":
        return finish({ action: "REJECT", code: "REFERENCE_NOT_FOUND" });
      case "REJECT_NOT_READY":
        return finish({ action: "REJECT", code: "REFERENCE_NOT_READY" });
      case "RESOLVE": {
        const request = {
          providerId: pending.providerId,
          playerId: pending.playerId,
          walletId: pending.walletId,
          roundId: pending.roundId,
          kind: pending.kind as SubmittedKind,
          money: pending.money,
          referenceExternalTransactionId:
            pending.referenceExternalTransactionId,
        };
        const decision = settleWager(
          {
            id: wallet.id,
            playerId: wallet.playerId,
            currency: wallet.currency,
            balance: wallet.balance,
          },
          request,
          reference ? { found: true, view: reference } : { found: false },
        );
        return decision.action === "WAIT" ? keepWaiting() : finish(decision);
      }
    }
  }

  // Step 1: what is already decided is answered without a lock.
  private async shortcut(
    cmd: SubmitCommand,
  ): Promise<SubmitResult | undefined> {
    return this.answerFor(
      cmd,
      await this.d.transactions.findIdentities(
        this.d.db,
        cmd.providerId,
        cmd.idempotencyKey,
        cmd.externalTransactionId,
      ),
    );
  }

  // A replay, a conflict (thrown), or nothing: the request is new.
  private answerFor(
    cmd: SubmitCommand,
    found: { byKey?: StoredRow; byExternal?: StoredRow },
  ): SubmitResult | undefined {
    const identity = (r?: StoredRow) =>
      r
        ? {
            id: r.id,
            idempotencyKey: r.idempotencyKey,
            externalTransactionId: r.externalTransactionId,
            payloadHash: r.payloadHash,
          }
        : undefined;
    const verdict = classifyIdempotency(
      cmd,
      identity(found.byKey),
      identity(found.byExternal),
    );
    if (verdict.kind === "NEW") return undefined;
    if (verdict.kind === "CONFLICT") throw new AppError(verdict.code);
    return this.replayOf(found.byKey!);
  }

  // What was stored is what is answered: the balance it saw and its own status (a FAILED one is the same 500 as when it happened).
  private replayOf(row: StoredRow): SubmitResult {
    if (row.status === "FAILED")
      throw new AppError("INTERNAL_INVARIANT_VIOLATION");
    const status =
      row.status === "PROCESSED"
        ? "PROCESSED"
        : row.status === "REJECTED"
          ? "REJECTED"
          : "PENDING_REFERENCE";
    return {
      transactionId: row.id,
      status,
      ...(status === "REJECTED" && row.failureCode
        ? { failureCode: row.failureCode as RejectionCode }
        : {}),
      ...(row.resultBalance ? { balance: row.resultBalance.toJSON() } : {}),
      idempotentReplay: true,
    };
  }

  // Steps 3 to 9. `rerun` is true on the one repetition that a violation of a unique index earns.
  private async run(
    cmd: SubmitCommand,
    ctx: { correlationId: string; source: SubmitSource },
    rerun: boolean,
  ): Promise<SubmitResult> {
    let lockWaitS: number | undefined;
    let claimConflict = false;
    try {
      const result = await this.d.db.transaction(async (tx) => {
        const started = performance.now();
        const wallet = await this.d.wallets.lockForUpdate(tx, cmd.walletId);
        lockWaitS = (performance.now() - started) / 1000;
        if (!wallet) throw new AppError("WALLET_NOT_FOUND"); // nothing is stored and the key stays free, and no inbox row either
        const duplicate = await this.inboxStep(tx, cmd, ctx.source);
        if (duplicate) return duplicate;
        const now = this.d.clock.now();
        const row = this.newTransaction(cmd, now);
        if (!(await this.d.transactions.claim(tx, row))) {
          claimConflict = true;
          const answer = this.answerFor(
            cmd,
            await this.d.transactions.findIdentities(
              tx,
              cmd.providerId,
              cmd.idempotencyKey,
              cmd.externalTransactionId,
            ),
          );
          if (!answer)
            throw invariantViolation(
              "the claim met a conflict and the lookup under the lock found nothing",
            );
          return answer;
        }
        const decision = settleWager(
          {
            id: wallet.id,
            playerId: wallet.playerId,
            currency: wallet.currency,
            balance: wallet.balance,
          },
          requestOf(cmd),
          await this.referenceOf(tx, cmd),
        );
        const answer = await this.decideAndWrite(
          tx,
          wallet,
          row,
          decision,
          ctx.correlationId,
          now,
        );
        this.d.faults?.hit("fail_before_commit"); // the last statement before the commit: whatever was written is rolled back with it
        return answer;
      });
      if (claimConflict) this.d.metrics.uniqueRetry();
      return result;
    } catch (error) {
      if (error instanceof DbError) {
        if (error.kind === "LOCK_TIMEOUT") this.d.metrics.lockTimeout();
        const unique =
          error.sqlstate === "23505"
            ? classifyUniqueViolation(error.constraint)
            : undefined;
        // the index caught what the rule had let through: the lock should have made it impossible, so it is counted and said, and the whole
        // request is run once more, which then finds the reversal taken and answers ALREADY_REVERSED
        if (
          (unique === "SINGLE_REVERSAL" || unique === "IDEMPOTENCY") &&
          !rerun
        ) {
          if (unique === "SINGLE_REVERSAL") this.d.metrics.reversalViolation();
          else this.d.metrics.uniqueRetry();
          log.warn({
            event: "unique_violation_rerun",
            walletId: cmd.walletId,
            providerId: cmd.providerId,
            errorCode: error.constraint,
            correlationId: ctx.correlationId,
          });
          return this.run(cmd, ctx, true);
        }
        if (error.kind === "INVARIANT" || unique !== undefined) {
          await this.persistFailed(cmd, ctx.correlationId, error);
          throw new AppError("INTERNAL_INVARIANT_VIOLATION");
        }
      }
      throw error;
    } finally {
      if (lockWaitS !== undefined) this.d.metrics.lockWait(lockWaitS);
    }
  }

  // Step 5, for the queue only: the message is recorded after the wallet is locked and before the request is claimed. A message that was
  // recorded with the same hash is a delivery that happened before: it is answered with what its request stored, and nothing is done twice.
  // Another hash under the same message id is a different request wearing the same id. Returns the answer for a duplicate, nothing for a new one.
  private async inboxStep(
    tx: Tx,
    cmd: SubmitCommand,
    source: SubmitSource,
  ): Promise<SubmitResult | undefined> {
    if (source.type !== "SQS") return undefined;
    const inbox = await this.d.inbox.insertOrGet(
      tx,
      source.consumerName,
      source.messageId,
      source.envelopeHash,
    );
    if (inbox.inserted) return undefined;
    if (inbox.storedHash !== source.envelopeHash)
      throw new AppError("MESSAGE_ID_CONFLICT");
    const found = await this.d.transactions.findIdentities(
      tx,
      cmd.providerId,
      cmd.idempotencyKey,
      cmd.externalTransactionId,
    );
    if (!found.byKey)
      throw invariantViolation(
        "the inbox has this message with the same request and the transaction is not there",
      );
    return this.replayOf(found.byKey);
  }

  private newTransaction(cmd: SubmitCommand, now: Date): WagerTransaction {
    return WagerTransaction.create({
      id: this.d.ids.next(),
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      idempotencyKey: cmd.idempotencyKey,
      payloadHash: cmd.payloadHash,
      walletId: cmd.walletId,
      playerId: cmd.playerId,
      roundId: cmd.roundId,
      gameId: cmd.gameId,
      kind: cmd.kind,
      money: cmd.money,
      referenceExternalTransactionId: cmd.referenceExternalTransactionId,
      createdAt: now,
    });
  }

  private async referenceOf(tx: Tx, cmd: SubmitCommand): Promise<Reference> {
    if (cmd.kind === "BET" || cmd.referenceExternalTransactionId === undefined)
      return { found: false }; // a BET ignores a reference, and the others without one need none
    const view = await this.d.transactions.findReference(
      tx,
      cmd.providerId,
      cmd.referenceExternalTransactionId,
    );
    return view ? { found: true, view } : { found: false };
  }

  // Steps 7 and 8: the decision becomes the writes. The ledger entry and the wallet move together (the schema checks it at COMMIT); the events go
  // in the same transaction, so they exist exactly when the effect does.
  private async decideAndWrite(
    tx: Tx,
    wallet: Wallet,
    row: WagerTransaction,
    decision: Decision,
    correlationId: string,
    now: Date,
  ): Promise<SubmitResult> {
    switch (decision.action) {
      case "APPLY":
      case "NO_BALANCE_EFFECT":
      case "REJECT": {
        const done = await this.finalizer.finalize(tx, {
          wallet,
          row,
          decision,
          now,
          correlationId,
        });
        return { transactionId: row.id, ...done, idempotentReplay: false };
      }
      case "WAIT": {
        row.markPendingReference();
        const expiresAt = pendingExpiresAt(now, this.d.timings.ttlMs);
        const nextAttemptAt = new Date(
          now.getTime() +
            pendingBackoffMs(0, this.d.timings, this.d.rng ?? Math.random),
        );
        await this.d.transactions.finalize(tx, row, {
          expiresAt,
          nextAttemptAt,
        });
        await this.d.outbox.insert(
          tx,
          WagerTransactionPendingReference.from(
            row,
            { expiresAt },
            {
              eventId: this.d.ids.next(),
              correlationId,
              causationId: row.id,
              occurredAt: now,
            },
          ),
        );
        return {
          transactionId: row.id,
          status: "PENDING_REFERENCE",
          idempotentReplay: false,
        };
      }
    }
  }

  // The financial transaction is rolled back, and the failure is written down in another one: the same request will find it and be answered
  // with the same 500, and an operator will find the row. The wallet is not locked for it: nothing is changed but the new row.
  private async persistFailed(
    cmd: SubmitCommand,
    correlationId: string,
    cause: DbError,
  ): Promise<void> {
    const now = this.d.clock.now();
    const failed = this.newTransaction(cmd, now);
    failed.fail("INTERNAL_INVARIANT_VIOLATION", now);
    log.error({
      event: "invariant_violation",
      transactionId: failed.id,
      walletId: cmd.walletId,
      providerId: cmd.providerId,
      errorCode: cause.constraint ?? cause.sqlstate ?? "INVARIANT",
      correlationId,
    });
    try {
      await this.d.db.transaction((tx) =>
        this.d.transactions.insertFailed(tx, failed),
      );
    } catch (error) {
      log.error({
        event: "failed_row_not_stored",
        transactionId: failed.id,
        walletId: cmd.walletId,
        errorCode:
          error instanceof DbError ? (error.sqlstate ?? error.kind) : "UNKNOWN",
        correlationId,
      });
    }
  }
}

function requestOf(cmd: SubmitCommand) {
  return {
    providerId: cmd.providerId,
    playerId: cmd.playerId,
    walletId: cmd.walletId,
    roundId: cmd.roundId,
    kind: cmd.kind,
    money: cmd.money,
    referenceExternalTransactionId: cmd.referenceExternalTransactionId,
  };
}
