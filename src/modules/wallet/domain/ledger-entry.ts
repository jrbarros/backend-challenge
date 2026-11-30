// An entry of the ledger: one balance change of one wallet, with the arithmetic of the movement in it. It has no field that can be assigned
// and no method that changes it: immutability is structural here as it is in the database (the trigger and the missing privileges).
import { DomainError } from "../../../shared/domain/errors";
import type { LedgerDirection } from "../../../shared/domain/ledger-direction";
import type { Money } from "../../../shared/domain/money";

// What a movement of the wallet produces, before an entry is made of it.
export interface LedgerLine {
  direction: LedgerDirection;
  amount: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion: number; // the version of the wallet after this movement
}

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion: number;
  createdAt: Date;
}

export class WalletLedgerEntry {
  private constructor(
    readonly id: string,
    readonly walletId: string,
    readonly transactionId: string,
    readonly direction: LedgerDirection,
    readonly money: Money,
    readonly balanceBefore: Money,
    readonly balanceAfter: Money,
    readonly walletVersion: number,
    readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  // Refuses a line whose arithmetic does not hold: balanceBefore plus or minus the money is balanceAfter.
  static create(p: {
    id: string;
    walletId: string;
    transactionId: string;
    line: LedgerLine;
    createdAt: Date;
  }): WalletLedgerEntry {
    const { line } = p;
    const entry = new WalletLedgerEntry(
      p.id,
      p.walletId,
      p.transactionId,
      line.direction,
      line.amount,
      line.balanceBefore,
      line.balanceAfter,
      line.walletVersion,
      p.createdAt,
    );
    if (!entry.isBalanced())
      throw new DomainError(
        `ledger entry ${p.id} is not balanced: ${line.balanceBefore} ${line.direction} ${line.amount} is not ${line.balanceAfter}`,
      );
    return entry;
  }

  // Rebuilds what was stored; it is shown as it is, not revalidated.
  static rehydrate(s: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      s.id,
      s.walletId,
      s.transactionId,
      s.direction,
      s.money,
      s.balanceBefore,
      s.balanceAfter,
      s.walletVersion,
      s.createdAt,
    );
  }

  isBalanced(): boolean {
    const expected =
      this.direction === "CREDIT"
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);
    return expected.equals(this.balanceAfter);
  }
}
