// A wager transaction: what a provider sent, and what became of it. It is born PENDING, and ends PROCESSED, REJECTED (a business rule said
// no) or FAILED (a known invariant was violated); PENDING_REFERENCE is the wait for the transaction it refers to. A terminal state never
// changes: asking is a programming error, not a business path. The same rule is a trigger in the database.
import {
  DomainError,
  InvalidTransactionStateError,
} from "../../../shared/domain/errors";
import type {
  FailureCode,
  RejectionCode,
} from "../../../shared/domain/failure-codes";
import type { LedgerDirection } from "../../../shared/domain/ledger-direction";
import type { Money } from "../../../shared/domain/money";

export type WagerKind =
  "OPENING" | "BET" | "WIN" | "LOSS" | "REFUND" | "ROLLBACK";
export type SubmittedKind = Exclude<WagerKind, "OPENING">; // OPENING is internal: it never comes through the API or the queue
export type WagerStatus =
  "PENDING" | "PENDING_REFERENCE" | "PROCESSED" | "REJECTED" | "FAILED";

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: SubmittedKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
}

export interface WagerTransactionState extends Omit<
  CreateWagerTransactionProps,
  "kind"
> {
  kind: WagerKind;
  status: WagerStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
}

// The side of the entry that undoes the entry of a transaction of this kind: a BET took money, so reversing it gives it back; a WIN and a
// REFUND gave money, so reversing them takes it back. Shared with the settlement policy so the rule is written once.
export function reversalDirection(referenceKind: WagerKind): LedgerDirection {
  if (referenceKind === "BET") return "CREDIT";
  if (referenceKind === "WIN" || referenceKind === "REFUND") return "DEBIT";
  throw new DomainError(`a ${referenceKind} cannot be reversed`);
}

const TERMINAL: readonly WagerStatus[] = ["PROCESSED", "REJECTED", "FAILED"];

export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerKind,
    readonly money: Money,
    // the id of the referenced transaction at the provider, not the internal one
    readonly referenceExternalTransactionId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  // Born PENDING. The reference a REFUND or a ROLLBACK needs is demanded here, once, for every way in.
  static create(p: CreateWagerTransactionProps): WagerTransaction {
    if ((p.kind as WagerKind) === "OPENING")
      throw new DomainError(
        "OPENING is internal: it cannot be created from a request",
      );
    if (
      (p.kind === "REFUND" || p.kind === "ROLLBACK") &&
      !p.referenceExternalTransactionId
    )
      throw new DomainError(`${p.kind} needs the reference it reverses`);
    return new WagerTransaction(
      p.id,
      p.providerId,
      p.externalTransactionId,
      p.idempotencyKey,
      p.payloadHash,
      p.walletId,
      p.playerId,
      p.roundId,
      p.gameId,
      p.kind,
      p.money,
      p.referenceExternalTransactionId,
      p.createdAt,
      "PENDING",
    );
  }

  // The credit that opens a wallet: a transaction of the service itself, with a key that exists once per wallet.
  static opening(p: {
    id: string;
    walletId: string;
    playerId: string;
    money: Money;
    payloadHash: string;
    createdAt: Date;
  }): WagerTransaction {
    const key = `opening:${p.walletId}`;
    return new WagerTransaction(
      p.id,
      "internal",
      key,
      key,
      p.payloadHash,
      p.walletId,
      p.playerId,
      "opening",
      "opening",
      "OPENING",
      p.money,
      undefined,
      p.createdAt,
      "PENDING",
    );
  }

  // What was stored is what happened: no transition runs and nothing is revalidated.
  static rehydrate(s: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      s.id,
      s.providerId,
      s.externalTransactionId,
      s.idempotencyKey,
      s.payloadHash,
      s.walletId,
      s.playerId,
      s.roundId,
      s.gameId,
      s.kind,
      s.money,
      s.referenceExternalTransactionId,
      s.createdAt,
      s.status,
      s.referenceTransactionId,
      s.failureCode,
      s.processedAt,
    );
  }

  get status(): WagerStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.assertOpen("PROCESSED");
    this._status = "PROCESSED";
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
  }

  // The reference is not there yet (or not finished): wait for it. Only a PENDING transaction starts waiting.
  markPendingReference(): void {
    if (this._status !== "PENDING")
      throw new InvalidTransactionStateError(
        `transaction ${this.id} is ${this._status} and cannot start waiting for its reference`,
      );
    this._status = "PENDING_REFERENCE";
  }

  reject(code: RejectionCode, at: Date): void {
    this.assertOpen("REJECTED");
    this._status = "REJECTED";
    this._failureCode = code;
    this._processedAt = at;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertOpen("FAILED");
    this._status = "FAILED";
    this._failureCode = code;
    this._processedAt = at;
  }

  isTerminal(): boolean {
    return TERMINAL.includes(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== "LOSS";
  }

  requiresReference(): boolean {
    return this.kind === "REFUND" || this.kind === "ROLLBACK";
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  // The side of the ledger entry this transaction makes. A ROLLBACK is the inverse of the entry of the transaction it reverses.
  ledgerDirectionFor(reference?: { kind: WagerKind }): LedgerDirection {
    switch (this.kind) {
      case "BET":
        return "DEBIT";
      case "WIN":
      case "REFUND":
      case "OPENING":
        return "CREDIT";
      case "LOSS":
        throw new DomainError("a LOSS moves nothing and has no ledger entry");
      case "ROLLBACK": {
        if (!reference)
          throw new DomainError(
            "a ROLLBACK takes its direction from the transaction it reverses",
          );
        return reversalDirection(reference.kind);
      }
    }
  }

  private assertOpen(to: WagerStatus): void {
    if (this.isTerminal())
      throw new InvalidTransactionStateError(
        `transaction ${this.id} is ${this._status} and cannot become ${to}`,
      );
  }
}
