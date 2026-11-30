// The business rule of the five kinds, as one pure function. HTTP, the queue and the worker all call it with what they read under the wallet
// lock, so there is one rule. It returns a value for every outcome, a rejection included: a rejection is a committed result, not an exception.
//
// The order of the checks decides which code a request gets when it breaks several rules, so it is part of the contract:
//   1. the player is the owner of the wallet            PLAYER_WALLET_MISMATCH
//   2. the currency is the wallet's                      CURRENCY_MISMATCH
//   3. by kind. For a reference: it is there (else WAIT), it is of the same provider, player, wallet, currency and round
//      (REFERENCE_MISMATCH), it is of a kind this one may refer to (REFERENCE_KIND_NOT_ALLOWED), it has finished (WAIT while it has not,
//      REFERENCE_NOT_PROCESSED when it was rejected or failed). A reversal then needs the same amount (AMOUNT_MISMATCH), a reference not
//      reversed yet (ALREADY_REVERSED), and a balance that can take it (REVERSAL_WOULD_OVERDRAW, BALANCE_LIMIT_EXCEEDED).
import { DomainError } from "../../../shared/domain/errors";
import type { RejectionCode } from "../../../shared/domain/failure-codes";
import type { LedgerDirection } from "../../../shared/domain/ledger-direction";
import type { Money } from "../../../shared/domain/money";
import {
  reversalDirection,
  type SubmittedKind,
  type WagerKind,
  type WagerStatus,
} from "./wager-transaction";

export interface WalletView {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
}

export interface RequestView {
  providerId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  kind: SubmittedKind;
  money: Money;
  referenceExternalTransactionId?: string;
}

export interface ReferenceView {
  id: string;
  providerId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  kind: WagerKind;
  status: WagerStatus;
  money: Money;
  reversed: boolean; // a PROCESSED REFUND or ROLLBACK already refers to it
}

export type Reference = { found: false } | { found: true; view: ReferenceView };

export type Decision =
  | {
      action: "APPLY";
      direction: LedgerDirection;
      amount: Money;
      referenceTransactionId?: string;
    }
  | { action: "NO_BALANCE_EFFECT"; referenceTransactionId?: string }
  | { action: "REJECT"; code: RejectionCode }
  | { action: "WAIT" };

const reject = (code: RejectionCode): Decision => ({ action: "REJECT", code });
const WAIT: Decision = { action: "WAIT" };

// What each kind may refer to. BET refers to nothing (a reference on it is ignored).
const REFERENCEABLE: Partial<Record<SubmittedKind, readonly WagerKind[]>> = {
  WIN: ["BET"],
  LOSS: ["BET"],
  REFUND: ["BET"],
  ROLLBACK: ["BET", "WIN", "REFUND"],
};

function credit(
  wallet: WalletView,
  amount: Money,
  referenceTransactionId?: string,
): Decision {
  if (wallet.balance.add(amount).exceedsCapacity())
    return reject("BALANCE_LIMIT_EXCEEDED");
  return {
    action: "APPLY",
    direction: "CREDIT",
    amount,
    referenceTransactionId,
  };
}

// The checks every reference passes before the kind has its say; returns the reference when it is processed and fit, or the decision that ends it.
function resolve(
  wallet: WalletView,
  request: RequestView,
  reference: Reference,
): ReferenceView | Decision {
  if (!reference.found) return WAIT;
  const view = reference.view;
  const sameContext =
    view.providerId === request.providerId &&
    view.playerId === request.playerId &&
    view.walletId === wallet.id &&
    view.money.currency === request.money.currency &&
    view.roundId === request.roundId;
  if (!sameContext) return reject("REFERENCE_MISMATCH");
  if (!REFERENCEABLE[request.kind]!.includes(view.kind))
    return reject("REFERENCE_KIND_NOT_ALLOWED");
  if (view.status === "PENDING" || view.status === "PENDING_REFERENCE")
    return WAIT;
  if (view.status !== "PROCESSED") return reject("REFERENCE_NOT_PROCESSED");
  return view;
}
const isDecision = (x: ReferenceView | Decision): x is Decision =>
  "action" in x;

export function settleWager(
  wallet: WalletView,
  request: RequestView,
  reference: Reference,
): Decision {
  if (request.playerId !== wallet.playerId)
    return reject("PLAYER_WALLET_MISMATCH");
  if (request.money.currency !== wallet.currency)
    return reject("CURRENCY_MISMATCH");

  switch (request.kind) {
    case "BET":
      if (wallet.balance.isLessThan(request.money))
        return reject("INSUFFICIENT_FUNDS");
      return { action: "APPLY", direction: "DEBIT", amount: request.money };

    case "WIN":
    case "LOSS": {
      let referenceTransactionId: string | undefined;
      if (request.referenceExternalTransactionId !== undefined) {
        const resolved = resolve(wallet, request, reference);
        if (isDecision(resolved)) return resolved;
        referenceTransactionId = resolved.id;
      }
      return request.kind === "WIN"
        ? credit(wallet, request.money, referenceTransactionId)
        : { action: "NO_BALANCE_EFFECT", referenceTransactionId };
    }

    case "REFUND":
    case "ROLLBACK": {
      if (request.referenceExternalTransactionId === undefined)
        throw new DomainError(
          `${request.kind} needs the reference it reverses`,
        );
      const resolved = resolve(wallet, request, reference);
      if (isDecision(resolved)) return resolved;
      if (!resolved.money.equals(request.money))
        return reject("AMOUNT_MISMATCH");
      if (resolved.reversed) return reject("ALREADY_REVERSED");
      const direction =
        request.kind === "REFUND" ? "CREDIT" : reversalDirection(resolved.kind);
      if (direction === "CREDIT")
        return credit(wallet, request.money, resolved.id);
      if (wallet.balance.isLessThan(request.money))
        return reject("REVERSAL_WOULD_OVERDRAW");
      return {
        action: "APPLY",
        direction,
        amount: request.money,
        referenceTransactionId: resolved.id,
      };
    }
  }
}
