import type { Database } from "../../../database/database";
import {
  type WagerTransactionRow,
  WagerTransactionSchema,
} from "../../../database/entities";
import { Money, type MoneyProps } from "../../../shared/domain/money";

export interface TransactionView {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: string;
  status: string;
  money: MoneyProps;
  failureCode?: string;
  balance?: MoneyProps; // the balance the request saw when it ended, in the currency of the wallet; absent while it waits
  referenceTransactionId?: string;
  createdAt: string;
  processedAt?: string;
}

function view(r: WagerTransactionRow): TransactionView {
  return {
    transactionId: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    walletId: r.walletId,
    kind: r.kind,
    status: r.status,
    money: Money.fromStored(r.amount, r.currency).toJSON(),
    ...(r.failureCode === null ? {} : { failureCode: r.failureCode }),
    ...(r.resultBalanceAmount === null || r.resultBalanceCurrency === null
      ? {}
      : {
          balance: Money.fromStored(
            r.resultBalanceAmount,
            r.resultBalanceCurrency,
          ).toJSON(),
        }),
    ...(r.referenceTransactionId === null
      ? {}
      : { referenceTransactionId: r.referenceTransactionId }),
    createdAt: r.createdAt.toISOString(),
    ...(r.processedAt === null
      ? {}
      : { processedAt: r.processedAt.toISOString() }),
  };
}

export class TransactionQueries {
  constructor(private readonly db: Database) {}

  async byId(id: string): Promise<TransactionView | undefined> {
    const row = await this.db.reading((em) =>
      em.findOne<WagerTransactionRow>(WagerTransactionSchema, { id }),
    );
    return row ? view(row) : undefined;
  }

  // By what the provider calls it: the key of its own.
  async byProvider(
    providerId: string,
    externalTransactionId: string,
  ): Promise<TransactionView | undefined> {
    const row = await this.db.reading((em) =>
      em.findOne<WagerTransactionRow>(WagerTransactionSchema, {
        providerId,
        externalTransactionId,
      }),
    );
    return row ? view(row) : undefined;
  }
}
