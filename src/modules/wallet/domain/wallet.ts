// The wallet: the aggregate that owns a balance and a version. The version starts at 1 and moves only when the balance does, so it orders the
// ledger entries; a movement either happens completely and returns its line, or changes nothing and says why. The service holds the row
// lock while it applies a movement; this class does not know about it.
import { DomainError } from "../../../shared/domain/errors";
import { Money } from "../../../shared/domain/money";
import type { LedgerLine } from "./ledger-entry";

export type Movement =
  | { ok: true; line: LedgerLine }
  | {
      ok: false;
      code:
        "INSUFFICIENT_FUNDS" | "CURRENCY_MISMATCH" | "BALANCE_LIMIT_EXCEEDED";
    };

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(p: {
    id: string;
    playerId: string;
    initialBalance: Money;
    now: Date;
  }): Wallet {
    return new Wallet(
      p.id,
      p.playerId,
      p.initialBalance.currency,
      p.initialBalance,
      1,
      p.now,
      p.now,
    );
  }

  // What the database holds is what happened: it is not revalidated.
  static rehydrate(s: WalletState): Wallet {
    return new Wallet(
      s.id,
      s.playerId,
      s.currency,
      s.balance,
      s.version,
      s.createdAt,
      s.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  // The OPENING credit of a wallet opened with money: it takes version 1 (opening does not raise the version) from a balance of zero.
  // A wallet opened at zero has none, and its first movement lands on version 2.
  openingLine(): LedgerLine | undefined {
    if (this._version !== 1 || !this._balance.isPositive()) return undefined;
    return {
      direction: "CREDIT",
      amount: this._balance,
      balanceBefore: Money.zero(this.currency),
      balanceAfter: this._balance,
      walletVersion: 1,
    };
  }

  debit(amount: Money, now: Date): Movement {
    this.assertPositive(amount);
    if (amount.currency !== this.currency)
      return { ok: false, code: "CURRENCY_MISMATCH" };
    if (this._balance.isLessThan(amount))
      return { ok: false, code: "INSUFFICIENT_FUNDS" };
    return this.apply("DEBIT", amount, this._balance.subtract(amount), now);
  }

  credit(amount: Money, now: Date): Movement {
    this.assertPositive(amount);
    if (amount.currency !== this.currency)
      return { ok: false, code: "CURRENCY_MISMATCH" };
    const after = this._balance.add(amount);
    if (after.exceedsCapacity())
      return { ok: false, code: "BALANCE_LIMIT_EXCEEDED" };
    return this.apply("CREDIT", amount, after, now);
  }

  private apply(
    direction: LedgerLine["direction"],
    amount: Money,
    after: Money,
    now: Date,
  ): Movement {
    const before = this._balance;
    this._balance = after;
    this._version += 1;
    this._updatedAt = now;
    return {
      ok: true,
      line: {
        direction,
        amount,
        balanceBefore: before,
        balanceAfter: after,
        walletVersion: this._version,
      },
    };
  }

  // The policy never asks for a movement of nothing, and the edge refuses it: reaching here with one is a bug, not a business outcome.
  private assertPositive(amount: Money): void {
    if (!amount.isPositive())
      throw new DomainError(
        `a movement needs an amount above zero, got ${amount}`,
      );
  }
}
