// The wager transactions, in SQL. `claim` is the INSERT of the use case (step 6 of the lock order): ON CONFLICT DO NOTHING with no target, so
// it answers for both idempotency uniques with no error to recover from. Lookups take a Reader, so they run in a transaction or, for the HTTP
// shortcut, on the pool.
import { type Reader, type Tx } from "../../../database/database";
import { executeWrite, type SqlWrite } from "../../../database/sql-write";
import { Money } from "../../../shared/domain/money";
import type { ReferenceView } from "../domain/settle-wager";
import type {
  WagerKind,
  WagerStatus,
  WagerTransaction,
} from "../domain/wager-transaction";

export interface StoredRow {
  id: string;
  providerId: string;
  idempotencyKey: string;
  externalTransactionId: string;
  payloadHash: string;
  walletId: string;
  kind: WagerKind;
  status: WagerStatus;
  failureCode: string | null;
  referenceTransactionId: string | null;
  resultBalance: Money | null; // what the request saw when it ended, in the currency of the wallet: what a replay answers
}

interface StoredSql {
  id: string;
  provider_id: string;
  idempotency_key: string;
  external_transaction_id: string;
  payload_hash: string;
  wallet_id: string;
  kind: WagerKind;
  status: WagerStatus;
  failure_code: string | null;
  reference_transaction_id: string | null;
  result_balance_amount: string | null;
  result_balance_currency: string | null;
}

const toStored = (r: StoredSql): StoredRow => ({
  id: r.id,
  providerId: r.provider_id,
  idempotencyKey: r.idempotency_key,
  externalTransactionId: r.external_transaction_id,
  payloadHash: r.payload_hash,
  walletId: r.wallet_id,
  kind: r.kind,
  status: r.status,
  failureCode: r.failure_code,
  referenceTransactionId: r.reference_transaction_id,
  resultBalance:
    r.result_balance_amount !== null && r.result_balance_currency !== null
      ? Money.fromStored(r.result_balance_amount, r.result_balance_currency)
      : null,
});

const COLUMNS = `id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, status, failure_code,
  reference_external_transaction_id, reference_transaction_id, result_balance_amount, result_balance_currency, expires_at, next_attempt_at, processed_at, created_at`;

export interface Outcome {
  resultBalance?: Money; // PROCESSED and REJECTED carry the balance they saw
  expiresAt?: Date; // PENDING_REFERENCE carries its deadline and when to look next
  nextAttemptAt?: Date;
}

export class TransactionRepository {
  // The two lookups of the idempotency check in one statement, each side found on its own: the key, and the external id of the provider.
  async findIdentities(
    reader: Reader,
    providerId: string,
    idempotencyKey: string,
    externalTransactionId: string,
  ): Promise<{ byKey?: StoredRow; byExternal?: StoredRow }> {
    const rows = (
      await reader.query<StoredSql>(
        `select id, provider_id, idempotency_key, external_transaction_id, payload_hash, wallet_id, kind, status, failure_code, reference_transaction_id, result_balance_amount, result_balance_currency
         from wager_transactions where provider_id = ? and (idempotency_key = ? or external_transaction_id = ?)`,
        [providerId, idempotencyKey, externalTransactionId],
      )
    ).map(toStored);
    const byKey = rows.find((r) => r.idempotencyKey === idempotencyKey);
    const byExternal = rows.find(
      (r) => r.externalTransactionId === externalTransactionId,
    );
    return {
      ...(byKey ? { byKey } : {}),
      ...(byExternal ? { byExternal } : {}),
    };
  }

  // The claim: true when the row went in, false when either unique already had it.
  claim(tx: Tx, t: WagerTransaction): Promise<boolean> {
    return this.insert(tx, t, {}, true);
  }

  // The FAILED row of a violated invariant, written in a transaction of its own after the financial one rolled back.
  insertFailed(tx: Tx, t: WagerTransaction): Promise<boolean> {
    return this.insert(tx, t, {}, true);
  }

  // The OPENING transaction of a wallet: new by construction, so a conflict is a bug and is an error, not a silent skip.
  async insertProcessedOpening(
    tx: Tx,
    t: WagerTransaction,
    resultBalance: Money,
  ): Promise<void> {
    await this.insert(tx, t, { resultBalance }, false);
  }

  private async insert(
    tx: Tx,
    t: WagerTransaction,
    o: Outcome,
    doNothingOnConflict: boolean,
  ): Promise<boolean> {
    const values = [
      t.id,
      t.providerId,
      t.externalTransactionId,
      t.idempotencyKey,
      t.payloadHash,
      t.walletId,
      t.playerId,
      t.roundId,
      t.gameId,
      t.kind,
      t.money.toJSON().amount,
      t.money.currency,
      t.status,
      t.failureCode ?? null,
      t.referenceExternalTransactionId ?? null,
      t.referenceTransactionId ?? null,
      o.resultBalance?.toJSON().amount ?? null,
      o.resultBalance?.currency ?? null,
      o.expiresAt ?? null,
      o.nextAttemptAt ?? null,
      t.processedAt ?? null,
      t.createdAt,
    ];
    const sql = `insert into wager_transactions (${COLUMNS}) values (${values.map(() => "?").join(", ")})${doNothingOnConflict ? " on conflict do nothing returning id" : ""}`;
    if (doNothingOnConflict) return (await tx.query(sql, values)).length === 1;
    await tx.execute(sql, values);
    return true;
  }

  // What a reversal, a WIN or a LOSS refers to, by the id the provider gave it, and whether it was reversed already.
  async findReference(
    reader: Reader,
    providerId: string,
    referenceExternalTransactionId: string,
  ): Promise<ReferenceView | undefined> {
    const [r] = await reader.query<{
      id: string;
      provider_id: string;
      player_id: string;
      wallet_id: string;
      round_id: string;
      kind: WagerKind;
      status: WagerStatus;
      amount: string;
      currency: string;
      reversed: boolean;
    }>(
      `select r.id, r.provider_id, r.player_id, r.wallet_id, r.round_id, r.kind, r.status, r.amount, r.currency,
              exists (select 1 from wager_transactions v where v.reference_transaction_id = r.id and v.status = 'PROCESSED' and v.kind in ('REFUND', 'ROLLBACK')) as reversed
       from wager_transactions r where r.provider_id = ? and r.external_transaction_id = ?`,
      [providerId, referenceExternalTransactionId],
    );
    if (!r) return undefined;
    return {
      id: r.id,
      providerId: r.provider_id,
      playerId: r.player_id,
      walletId: r.wallet_id,
      roundId: r.round_id,
      kind: r.kind,
      status: r.status,
      money: Money.fromStored(r.amount, r.currency),
      reversed: r.reversed,
    };
  }

  // The one UPDATE of the claimed row to where it ends (or waits). The schedule columns keep what they had when not given.
  async finalize(tx: Tx, t: WagerTransaction, o: Outcome): Promise<void> {
    await executeWrite(tx, this.finalizeStatement(t, o));
  }

  finalizeStatement(t: WagerTransaction, o: Outcome): SqlWrite {
    return {
      sql: `update wager_transactions set status = ?, failure_code = ?, reference_transaction_id = ?, result_balance_amount = ?, result_balance_currency = ?,
         expires_at = coalesce(?, expires_at), next_attempt_at = coalesce(?, next_attempt_at), processed_at = ? where id = ?`,
      params: [
        t.status,
        t.failureCode ?? null,
        t.referenceTransactionId ?? null,
        o.resultBalance?.toJSON().amount ?? null,
        o.resultBalance?.currency ?? null,
        o.expiresAt ?? null,
        o.nextAttemptAt ?? null,
        t.processedAt ?? null,
        t.id,
      ],
      description: `finalizing transaction ${t.id}`,
      expectedRows: 1,
    };
  }
}
