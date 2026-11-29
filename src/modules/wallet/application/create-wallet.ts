// Opening a wallet. With money, the OPENING transaction (internal, with its own key per wallet), its CREDIT entry at version 1 from zero and
// the event of the balance go in the same transaction as the wallet, so a wallet never exists with a balance that has no entry behind it
// (the deferred check of the schema would refuse it anyway). Opened at zero it has none of these.
import type { Database } from '../../../database/database';
import { DbError } from '../../../database/db-error';
import type { Money, MoneyProps } from '../../../shared/domain/money';
import { AppError } from '../../../shared/errors';
import type { Clock, IdGenerator } from '../../../shared/ports';
import { WalletBalanceChanged } from '../../messaging/domain/events';
import type { OutboxRepository } from '../../messaging/infrastructure/outbox.repository';
import { openingHash } from '../../wagering/domain/idempotency';
import { WagerTransaction } from '../../wagering/domain/wager-transaction';
import type { TransactionRepository } from '../../wagering/infrastructure/transaction.repository';
import { WalletLedgerEntry } from '../domain/ledger-entry';
import { Wallet } from '../domain/wallet';
import type { LedgerRepository } from '../infrastructure/ledger.repository';
import type { WalletRepository } from '../infrastructure/wallet.repository';

export interface CreatedWallet {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export class CreateWallet {
  constructor(
    private readonly db: Database,
    private readonly wallets: WalletRepository,
    private readonly ledger: LedgerRepository,
    private readonly transactions: TransactionRepository,
    private readonly outbox: OutboxRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(cmd: { playerId: string; initialBalance: Money }, ctx: { correlationId: string }): Promise<CreatedWallet> {
    const now = this.clock.now();
    const wallet = Wallet.open({ id: this.ids.next(), playerId: cmd.playerId, initialBalance: cmd.initialBalance, now });
    try {
      await this.db.transaction(async (tx) => {
        await this.wallets.insert(tx, wallet);
        const line = wallet.openingLine();
        if (!line) return;
        const opening = WagerTransaction.opening({ id: this.ids.next(), walletId: wallet.id, playerId: wallet.playerId, money: cmd.initialBalance, payloadHash: openingHash(wallet.id), createdAt: now });
        opening.markProcessed(undefined, now);
        await this.transactions.insertProcessedOpening(tx, opening, wallet.balance);
        await this.ledger.insert(tx, WalletLedgerEntry.create({ id: this.ids.next(), walletId: wallet.id, transactionId: opening.id, line, createdAt: now }));
        // the balance changed, so the one event of an opening is WalletBalanceChanged; it is not a transaction of a provider, so no Processed
        await this.outbox.insert(tx, WalletBalanceChanged.from({ walletId: wallet.id, transactionId: opening.id, line }, { eventId: this.ids.next(), correlationId: ctx.correlationId, causationId: opening.id, occurredAt: now }));
      });
    } catch (error) {
      if (error instanceof DbError && error.sqlstate === '23505' && error.constraint === 'uq_wallet_player_currency') throw new AppError('WALLET_ALREADY_EXISTS');
      throw error;
    }
    return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
  }
}
