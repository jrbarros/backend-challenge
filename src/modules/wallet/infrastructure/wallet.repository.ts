// The wallet row, in SQL. The lock is FOR NO KEY UPDATE: it excludes the other writers of the wallet and does not conflict with the
// FOR KEY SHARE that a foreign key takes, which is what deadlocks FOR UPDATE (ADR 0004). The update names the version it expects.
import type { Tx } from "../../../database/database";
import { executeWrite, type SqlWrite } from "../../../database/sql-write";
import { Money } from "../../../shared/domain/money";
import { Wallet } from "../domain/wallet";

interface WalletSql {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toWallet = (r: WalletSql): Wallet =>
  Wallet.rehydrate({
    id: r.id,
    playerId: r.player_id,
    currency: r.currency,
    balance: Money.fromStored(r.balance, r.currency),
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

export class WalletRepository {
  async lockForUpdate(tx: Tx, id: string): Promise<Wallet | undefined> {
    const [row] = await tx.query<WalletSql>(
      "select id, player_id, currency, balance, version, created_at, updated_at from wallets where id = ? for no key update",
      [id],
    );
    return row ? toWallet(row) : undefined;
  }

  async insert(tx: Tx, w: Wallet): Promise<void> {
    await tx.execute(
      "insert into wallets (id, player_id, currency, balance, version, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
      [
        w.id,
        w.playerId,
        w.currency,
        w.balance.toJSON().amount,
        w.version,
        w.createdAt,
        w.updatedAt,
      ],
    );
  }

  // The wallet holds the new balance and version; the row must still be at `expectedVersion`. Under the lock it always is: a different
  // count is a bug of ours, and ends as an invariant violation, never as a silent lost update.
  async updateBalance(
    tx: Tx,
    w: Wallet,
    expectedVersion: number,
  ): Promise<void> {
    await executeWrite(tx, this.updateBalanceStatement(w, expectedVersion));
  }

  updateBalanceStatement(w: Wallet, expectedVersion: number): SqlWrite {
    return {
      sql: "update wallets set balance = ?, version = ?, updated_at = ? where id = ? and version = ?",
      params: [
        w.balance.toJSON().amount,
        w.version,
        w.updatedAt,
        w.id,
        expectedVersion,
      ],
      description: `updating wallet ${w.id} at version ${expectedVersion}`,
      expectedRows: 1,
    };
  }
}
