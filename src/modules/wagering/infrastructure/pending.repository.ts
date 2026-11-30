// The SQL of the transactions that wait for their reference. The wake-up and the recovery grace are single statements; the worker claims with a
// short lease in autocommit (the next look is pushed ahead, no column of its own), and then locks each row in a transaction of its own, after
// the wallet, which is the order of the main path.
import type { Database, Tx } from "../../../database/database";
import { executeWrite, type SqlWrite } from "../../../database/sql-write";
import { Money } from "../../../shared/domain/money";
import type { WagerKind, WagerStatus } from "../domain/wager-transaction";

export interface PendingRow {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerKind;
  money: Money;
  referenceExternalTransactionId: string;
  createdAt: Date;
  status: WagerStatus;
  attempts: number;
  expiresAt: Date;
  nextAttemptAt: Date;
}

interface PendingSql {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  payload_hash: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: WagerKind;
  amount: string;
  currency: string;
  reference_external_transaction_id: string;
  created_ms: number;
  status: WagerStatus;
  attempts: number;
  expires_ms: number;
  next_attempt_ms: number;
}

export class PendingRepository {
  // After a transaction became PROCESSED or REJECTED: the rows that wait for it are made due now, filtered by provider, wallet and the id the
  // provider gave it. It processes nothing: the worker does, in its own turn, under the lock of the wallet.
  async wakeDependents(
    tx: Tx,
    o: { providerId: string; walletId: string; externalTransactionId: string },
  ): Promise<number> {
    return executeWrite(tx, this.wakeDependentsStatement(o));
  }

  wakeDependentsStatement(o: {
    providerId: string;
    walletId: string;
    externalTransactionId: string;
    excludeTransactionId?: string;
  }): SqlWrite {
    return {
      sql: `update wager_transactions set next_attempt_at = now()
        where status = 'PENDING_REFERENCE' and provider_id = ? and wallet_id = ? and reference_external_transaction_id = ? and next_attempt_at > now()${o.excludeTransactionId ? " and id <> ?" : ""}`,
      params: [
        o.providerId,
        o.walletId,
        o.externalTransactionId,
        ...(o.excludeTransactionId ? [o.excludeTransactionId] : []),
      ],
      description: "waking dependent transactions",
    };
  }

  // (The driver of the ORM returns timestamps as text, so the ones read here are read as epoch milliseconds and made into Dates.)
  // The worker's claim: the rows whose look is due the longest, with their next look pushed `leaseMs` ahead. What comes back is the lease mark,
  // which the worker must still find in the row when it holds the lock of the wallet: if it does not, someone else took the row, and it gives up.
  // They come back oldest first (an UPDATE returns its rows in no order of its own): the worker takes the rows of a wallet in the order it gets
  // them, and of two reversals that wait for the same reference the one that was asked first is the one that must take it.
  async claimDue(
    db: Database,
    o: { limit: number; leaseMs: number },
  ): Promise<{ id: string; walletId: string; leaseMark: Date }[]> {
    const rows = await db.query<{
      id: string;
      wallet_id: string;
      next_attempt_ms: number;
    }>(
      `with claimed as (
         update wager_transactions set next_attempt_at = now() + (? * interval '1 millisecond')
          where id in (
            select id from wager_transactions where status = 'PENDING_REFERENCE' and next_attempt_at <= now()
             order by next_attempt_at, created_at limit ? for no key update skip locked)
          returning id, wallet_id, next_attempt_at, created_at)
       select id, wallet_id, (extract(epoch from next_attempt_at) * 1000)::float8 as next_attempt_ms from claimed order by created_at, id`,
      [o.leaseMs, o.limit],
    );
    return rows.map((r) => ({
      id: r.id,
      walletId: r.wallet_id,
      leaseMark: new Date(r.next_attempt_ms),
    }));
  }

  // The row, locked, read again. `leaseMarkMatches` compares to the millisecond: a Date holds no more than that, and the lease moves by seconds.
  async lockRow(
    tx: Tx,
    id: string,
    leaseMark: Date,
  ): Promise<(PendingRow & { leaseMarkMatches: boolean }) | undefined> {
    const [r] = await tx.query<PendingSql & { lease_ok: boolean }>(
      `select id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id,
              (extract(epoch from created_at) * 1000)::float8 as created_ms, status, attempts, (extract(epoch from expires_at) * 1000)::float8 as expires_ms,
              (extract(epoch from next_attempt_at) * 1000)::float8 as next_attempt_ms, abs(extract(epoch from next_attempt_at - ?::timestamptz)) < 0.002 as lease_ok
         from wager_transactions where id = ? for no key update`,
      [leaseMark.toISOString(), id],
    );
    if (!r) return undefined;
    return {
      id: r.id,
      providerId: r.provider_id,
      externalTransactionId: r.external_transaction_id,
      idempotencyKey: r.idempotency_key,
      payloadHash: r.payload_hash,
      walletId: r.wallet_id,
      playerId: r.player_id,
      roundId: r.round_id,
      gameId: r.game_id,
      kind: r.kind,
      money: Money.fromStored(r.amount, r.currency),
      referenceExternalTransactionId: r.reference_external_transaction_id,
      createdAt: new Date(r.created_ms),
      status: r.status,
      attempts: r.attempts,
      expiresAt: new Date(r.expires_ms),
      nextAttemptAt: new Date(r.next_attempt_ms),
      leaseMarkMatches: r.lease_ok,
    };
  }

  // A look that found nothing: one more attempt and the next look. Only the worker that decided writes it.
  async scheduleNext(
    tx: Tx,
    id: string,
    o: { attempts: number; nextAttemptAt: Date },
  ): Promise<void> {
    await tx.execute(
      "update wager_transactions set attempts = ?, next_attempt_at = ? where id = ?",
      [o.attempts, o.nextAttemptAt, id],
    );
  }

  // After an outage the waiting rows get at least `graceMs` more, so that a reference that sat in the queue during it can arrive first.
  async extendExpiry(db: Database, graceMs: number): Promise<number> {
    const rows = await db.query(
      `update wager_transactions set expires_at = greatest(expires_at, now() + (? * interval '1 millisecond')) where status = 'PENDING_REFERENCE' and expires_at < now() + (? * interval '1 millisecond') returning id`,
      [graceMs, graceMs],
    );
    return rows.length;
  }
}
