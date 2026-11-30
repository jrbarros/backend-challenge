// The read side of the wallet: the wallet itself and its ledger, through the entity schemas (the one place the ORM reads rows). The ledger is
// paged by the wallet version, which is unique per wallet and grows with every movement under the lock: a page is "the entries below this
// version", so entries that arrive while a client reads never repeat or skip one of the pages it already has.
import type { Database } from "../../../database/database";
import {
  type LedgerEntryRow,
  LedgerEntrySchema,
  type WalletRow,
  WalletSchema,
} from "../../../database/entities";
import { Money, type MoneyProps } from "../../../shared/domain/money";

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}
export interface LedgerItem {
  id: string;
  transactionId: string;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
  createdAt: string;
}

export class WalletQueries {
  constructor(private readonly db: Database) {}

  wallet(id: string): Promise<WalletView | undefined> {
    return this.db.reading(async (em) => {
      const w = await em.findOne<WalletRow>(WalletSchema, { id });
      return w
        ? {
            id: w.id,
            playerId: w.playerId,
            balance: Money.fromStored(w.balance, w.currency).toJSON(),
            version: w.version,
          }
        : undefined;
    });
  }

  // `undefined` for a wallet that is not there; otherwise the page below `beforeVersion` (or the newest) and the version to continue from, if there is more.
  ledger(
    walletId: string,
    o: { beforeVersion?: number; limit: number },
  ): Promise<{ items: LedgerItem[]; nextBeforeVersion?: number } | undefined> {
    return this.db.reading(async (em) => {
      if (!(await em.findOne<WalletRow>(WalletSchema, { id: walletId })))
        return undefined;
      const rows = await em.find<LedgerEntryRow>(
        LedgerEntrySchema,
        {
          walletId,
          ...(o.beforeVersion === undefined
            ? {}
            : { walletVersion: { $lt: o.beforeVersion } }),
        },
        { orderBy: { walletVersion: "desc" }, limit: o.limit + 1 }, // one more than asked, to know whether there is a next page
      );
      const page = rows.slice(0, o.limit);
      const items = page.map((r) => ({
        id: r.id,
        transactionId: r.transactionId,
        direction: r.direction,
        money: Money.fromStored(r.amount, r.currency).toJSON(),
        balanceBefore: Money.fromStored(r.balanceBefore, r.currency).toJSON(),
        balanceAfter: Money.fromStored(r.balanceAfter, r.currency).toJSON(),
        walletVersion: r.walletVersion,
        createdAt: r.createdAt.toISOString(),
      }));
      return {
        items,
        ...(rows.length > o.limit
          ? { nextBeforeVersion: page[page.length - 1]!.walletVersion }
          : {}),
      };
    });
  }
}
