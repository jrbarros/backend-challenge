// The integration events (README section 11): an abstract envelope and one concrete class per event, with the type and the version in the
// class and never in a string at the call site. `data` holds MoneyProps strings, never a Money, so the payload is plain JSON that can be stored
// and versioned. The events are built inside the financial transaction and written to the outbox with it; nothing here publishes anything.
import { DomainError } from "../../../shared/domain/errors";
import type { RejectionCode } from "../../../shared/domain/failure-codes";
import type { LedgerDirection } from "../../../shared/domain/ledger-direction";
import type { Money, MoneyProps } from "../../../shared/domain/money";
import type { LedgerLine } from "../../wallet/domain/ledger-entry";
import type {
  WagerKind,
  WagerTransaction,
} from "../../wagering/domain/wager-transaction";

export interface EventContext {
  eventId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
}

interface IntegrationEventProps<T> extends EventContext {
  aggregateId: string;
  data: T;
}

export interface EventEnvelope<T = unknown> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string; // ISO-8601
  version: number;
  data: T;
}

export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAt = props.occurredAt;
    this.data = props.data;
  }

  // The envelope as the outbox stores it and the queue carries it. An absent causation id is left out, not null.
  toJSON(): EventEnvelope<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId === undefined
        ? {}
        : { causationId: this.causationId }),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data,
    };
  }
}

interface TransactionEventBase {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

function baseOf(tx: WagerTransaction): TransactionEventBase {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    ...(tx.referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId: tx.referenceExternalTransactionId }),
  };
}

function expectStatus(tx: WagerTransaction, status: string): void {
  if (tx.status !== status)
    throw new DomainError(
      `an event of a ${status} transaction was asked for transaction ${tx.id}, which is ${tx.status}`,
    );
}

export interface WagerTransactionProcessedData extends TransactionEventBase {
  status: "PROCESSED";
  balance: MoneyProps;
  walletVersion: number;
  referenceTransactionId?: string;
}

// Any applied transaction, a LOSS included (then the balance and the version are the unchanged ones of the wallet).
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;

  static from(
    tx: WagerTransaction,
    after: { balance: Money; walletVersion: number },
    ctx: EventContext,
  ): WagerTransactionProcessed {
    expectStatus(tx, "PROCESSED");
    return new WagerTransactionProcessed({
      ...ctx,
      aggregateId: tx.walletId,
      data: {
        ...baseOf(tx),
        status: "PROCESSED",
        balance: after.balance.toJSON(),
        walletVersion: after.walletVersion,
        ...(tx.referenceTransactionId === undefined
          ? {}
          : { referenceTransactionId: tx.referenceTransactionId }),
      },
    });
  }
}

export interface WagerTransactionRejectedData extends TransactionEventBase {
  status: "REJECTED";
  failureCode: RejectionCode;
  balance: MoneyProps;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;

  static from(
    tx: WagerTransaction,
    seen: { balance: Money },
    ctx: EventContext,
  ): WagerTransactionRejected {
    expectStatus(tx, "REJECTED");
    return new WagerTransactionRejected({
      ...ctx,
      aggregateId: tx.walletId,
      data: {
        ...baseOf(tx),
        status: "REJECTED",
        failureCode: tx.failureCode as RejectionCode,
        balance: seen.balance.toJSON(),
      },
    });
  }
}

export interface WagerTransactionPendingReferenceData extends TransactionEventBase {
  status: "PENDING_REFERENCE";
  expiresAt: string;
}

// Written once, when the transaction starts to wait, and never again at each look of the worker.
export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;

  static from(
    tx: WagerTransaction,
    wait: { expiresAt: Date },
    ctx: EventContext,
  ): WagerTransactionPendingReference {
    expectStatus(tx, "PENDING_REFERENCE");
    return new WagerTransactionPendingReference({
      ...ctx,
      aggregateId: tx.walletId,
      data: {
        ...baseOf(tx),
        status: "PENDING_REFERENCE",
        expiresAt: wait.expiresAt.toISOString(),
      },
    });
  }
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

// Only when the balance moved: it is made from the line of the ledger, so it cannot exist without one.
export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(
    p: { walletId: string; transactionId: string; line: LedgerLine },
    ctx: EventContext,
  ): WalletBalanceChanged {
    const { line } = p;
    return new WalletBalanceChanged({
      ...ctx,
      aggregateId: p.walletId,
      data: {
        walletId: p.walletId,
        transactionId: p.transactionId,
        direction: line.direction,
        money: line.amount.toJSON(),
        balanceBefore: line.balanceBefore.toJSON(),
        balanceAfter: line.balanceAfter.toJSON(),
        walletVersion: line.walletVersion,
      },
    });
  }
}
