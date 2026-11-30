// Rows that the use case would not write the way a test needs them: the state after something was lost, or after time passed.
import {
  HASH,
  insertTransaction,
  transactionRow,
  type TransactionRow,
} from "../integration/schema/_rows";
import { uuid } from "./builders";
import type { SqlClient } from "./sql";

type Wallet = { id: string; playerId: string };

// A PROCESSED BET with its DEBIT entry and the wallet moved, all in ONE statement (the wallet must match its last entry at every commit), and
// no wake-up of whoever waits for it: what a lost wake-up looks like to the worker.
export async function insertProcessedBet(
  sql: SqlClient,
  wallet: Wallet,
  o: {
    externalId: string;
    amount: string;
    providerId?: string;
    roundId?: string;
  },
): Promise<{ transactionId: string }> {
  const [id, entryId] = [uuid(), uuid()];
  const providerId = o.providerId ?? "provider-a";
  await sql.query(
    `with w as (select balance, version from wallets where id = $5),
          bet as (
            insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, status,
                                            result_balance_amount, result_balance_currency, processed_at)
            select $1, $2, $3, $4, $9, $5, $6, $10, 'fortune-chimp', 'BET', $7::numeric, 'BRL', 'PROCESSED', w.balance - $7::numeric, 'BRL', now() from w returning id
          ),
          entry as (
            insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version)
            select $8, $5, $1, 'DEBIT', $7::numeric, 'BRL', w.balance, w.balance - $7::numeric, w.version + 1 from w returning id
          )
     update wallets set balance = balance - $7::numeric, version = version + 1, updated_at = now() where id = $5`,
    [
      id,
      providerId,
      o.externalId,
      `${providerId}:${o.externalId}`,
      wallet.id,
      wallet.playerId,
      o.amount,
      entryId,
      HASH,
      o.roundId ?? "round-987",
    ],
  );
  return { transactionId: id };
}

// A PENDING_REFERENCE row, with the deadline and the next look the test chooses (by default a deadline in an hour and a look that is due).
export async function insertPending(
  sql: SqlClient,
  wallet: Wallet,
  o: {
    kind: "REFUND" | "ROLLBACK" | "WIN" | "LOSS";
    externalId: string;
    reference: string;
    amount: string;
    providerId?: string;
    roundId?: string;
    expiresAt?: string;
    nextAttemptAt?: string;
  },
): Promise<{ transactionId: string }> {
  const providerId = o.providerId ?? "provider-a";
  const row: TransactionRow = transactionRow(wallet.id, {
    providerId,
    externalTransactionId: o.externalId,
    idempotencyKey: `${providerId}:${o.externalId}`,
    playerId: wallet.playerId,
    roundId: o.roundId ?? "round-987",
    gameId: "fortune-chimp",
    kind: o.kind,
    amount: o.amount,
    status: "PENDING_REFERENCE",
    referenceExternalTransactionId: o.reference,
    expiresAt: o.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
    nextAttemptAt:
      o.nextAttemptAt ?? new Date(Date.now() - 1_000).toISOString(),
  });
  await insertTransaction(sql, row);
  return { transactionId: row.id };
}
