import type { Tx } from "../../../database/database";
import { executeWrite, type SqlWrite } from "../../../database/sql-write";
import type { WalletLedgerEntry } from "../domain/ledger-entry";

// The ledger is written and never changed: this repository can only insert (the runtime role cannot do more).
export class LedgerRepository {
  async insert(tx: Tx, e: WalletLedgerEntry): Promise<void> {
    await executeWrite(tx, this.insertStatement(e));
  }

  insertStatement(e: WalletLedgerEntry): SqlWrite {
    return {
      sql: "insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [
        e.id,
        e.walletId,
        e.transactionId,
        e.direction,
        e.money.toJSON().amount,
        e.money.currency,
        e.balanceBefore.toJSON().amount,
        e.balanceAfter.toJSON().amount,
        e.walletVersion,
        e.createdAt,
      ],
      description: `inserting ledger entry ${e.id}`,
      expectedRows: 1,
    };
  }
}
