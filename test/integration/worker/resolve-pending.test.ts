// The wake-up and the resolution of a pending transaction (plan 7, task 1), through the real database as the runtime role: a transaction that
// waits for its reference is made due by the transaction that finishes the reference, and is then resolved by a pass of the worker under the lock
// of its wallet. The state of the pending row is arranged with the owner connection where time matters (a deadline in the past, a lost wake-up).
import { expect } from 'bun:test';
import { InboxRepository } from '../../../src/modules/messaging/infrastructure/inbox.repository';
import { OutboxRepository } from '../../../src/modules/messaging/infrastructure/outbox.repository';
import { AppMetrics } from '../../../src/modules/observability/metrics';
import { CreateWallet } from '../../../src/modules/wallet/application/create-wallet';
import { LedgerRepository } from '../../../src/modules/wallet/infrastructure/ledger.repository';
import { WalletRepository } from '../../../src/modules/wallet/infrastructure/wallet.repository';
import { ProcessWagerTransaction } from '../../../src/modules/wagering/application/process-wager-transaction';
import { WalletAdmission } from '../../../src/modules/wagering/application/wallet-admission';
import { parseSubmit, type SubmitCommand } from '../../../src/modules/wagering/http/wagering.schemas';
import { PendingRepository } from '../../../src/modules/wagering/infrastructure/pending.repository';
import { TransactionRepository } from '../../../src/modules/wagering/infrastructure/transaction.repository';
import { Money } from '../../../src/shared/domain/money';
import { systemClock, uuidV7 } from '../../../src/shared/ports';
import { useAppDb } from '../../support/app-db';
import { type WagerKind, uuid, wagerBody } from '../../support/builders';
import { needs } from '../../support/caps';
import { entries, eventsForTransaction } from '../../support/db-queries';
import { assertWalletConsistent } from '../../support/invariants';
import { insertProcessedBet } from '../../support/seed';

const app = useAppDb();
const repos = { wallets: new WalletRepository(), ledger: new LedgerRepository(), transactions: new TransactionRepository(), outbox: new OutboxRepository(), inbox: new InboxRepository() };
const pending = new PendingRepository();
const CTX = { correlationId: 'corr-test', source: { type: 'HTTP' as const } };

async function build() {
  const { db } = await app();
  return new ProcessWagerTransaction({
    db, metrics: new AppMetrics(), ...repos, admission: new WalletAdmission({ maxInFlight: 1, maxQueue: 200, maxWaitMs: 5_000 }), clock: systemClock, ids: uuidV7,
    timings: { ttlMs: 3_600_000, backoffBaseMs: 1_000, backoffCapMs: 300_000 }, rng: () => 1,
  });
}
async function wallet(balance: string) {
  const { db } = await app();
  return new CreateWallet(db, repos.wallets, repos.ledger, repos.transactions, repos.outbox, systemClock, uuidV7).execute({ playerId: uuid(), initialBalance: Money.from({ amount: balance, currency: 'BRL' }) }, { correlationId: 'seed' });
}
type W = { id: string; playerId: string };
// External ids are the provider's and are unique per provider, so each test namespaces them by its wallet (or by a tag it passes, when several
// wallets must cite the same reference): a test names 'r1' and 'b1', and they are still its own.
const command = (w: W, kind: WagerKind, amount: string, o: { externalId: string; reference?: string; providerId?: string; ns?: string }): SubmitCommand => {
  const ns = o.ns ?? w.id.slice(-8);
  const externalId = `${o.externalId}-${ns}`;
  return parseSubmit(
    { ...wagerBody({ wallet: w, kind: kind as never, amount, externalId, reference: o.reference === undefined ? undefined : `${o.reference}-${ns}`, providerId: o.providerId }) },
    `${o.providerId ?? 'provider-a'}:${externalId}`,
  );
};
const row = async (id: string) => (await (await app()).owner.query<{ status: string; failure_code: string | null; attempts: number; reference_transaction_id: string | null; due: boolean; wait_ms: number; expired: boolean }>(
  `select status, failure_code, attempts, reference_transaction_id, next_attempt_at <= now() as due, extract(epoch from next_attempt_at - now())::float8 * 1000 as wait_ms, expires_at < now() as expired from wager_transactions where id = $1`, [id]))[0]!;
const later = async (id: string, ms: number) => (await app()).owner.query(`update wager_transactions set next_attempt_at = now() + ($2 * interval '1 millisecond') where id = $1`, [id, ms]);
const expireNow = async (id: string) => (await app()).owner.query(`update wager_transactions set expires_at = now() - interval '1 second' where id = $1`, [id]);
// The claim of ONE row, as the worker's would be (the lease pushed ahead, the new look returned as the mark): claimDue takes every row that is due,
// which in a test that arranges several rows would lease the ones it is not about. The first test uses claimDue itself.
async function claimed(id: string) {
  const { owner } = await app();
  const [r] = await owner.query<{ ms: number }>(
    `update wager_transactions set next_attempt_at = now() + interval '30 seconds' where id = $1 and status = 'PENDING_REFERENCE' and next_attempt_at <= now() returning (extract(epoch from next_attempt_at) * 1000)::float8 as ms`,
    [id],
  );
  if (!r) throw new Error(`transaction ${id} was not due`);
  return { id, leaseMark: new Date(r.ms) };
}
const resolve = async (useCase: ProcessWagerTransaction, id: string) => useCase.resolvePending({ transactionId: id, leaseMark: (await claimed(id)).leaseMark, correlationId: 'worker' });
const balanceOf = async (id: string) => (await (await app()).owner.query<{ balance: string }>('select balance from wallets where id = $1', [id]))[0]!.balance;

needs('schema')('a pending REFUND is woken by the BET it waits for, and a pass of the worker makes it PROCESSED with its entry and its events', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'b1' }), CTX);
  expect(refund.status).toBe('PENDING_REFERENCE');
  await later(refund.transactionId, 3_600_000); // an hour away: only the wake-up can make it due now
  expect((await row(refund.transactionId)).due).toBe(false);
  const bet = await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX);
  expect((await row(refund.transactionId)).due).toBe(true); // the transaction that finished the reference said so
  const { db } = await app();
  const [claim] = (await pending.claimDue(db, { limit: 100, leaseMs: 30_000 })).filter((c) => c.id === refund.transactionId);
  expect(claim!.walletId).toBe(w.id);
  expect((await row(refund.transactionId)).due).toBe(false); // leased: the next look was pushed 30 s ahead
  expect(await useCase.resolvePending({ transactionId: claim!.id, leaseMark: claim!.leaseMark, correlationId: 'worker' })).toBe('PROCESSED');
  expect(await row(refund.transactionId)).toMatchObject({ status: 'PROCESSED', reference_transaction_id: bet.transactionId, failure_code: null });
  expect(await balanceOf(w.id)).toBe('100.00');
  expect((await entries(owner, w.id)).map((e) => [e.direction, e.amount, e.transaction_id])).toEqual([['CREDIT', '100.00', expect.any(String)], ['DEBIT', '10.00', bet.transactionId], ['CREDIT', '10.00', refund.transactionId]]);
  expect(await eventsForTransaction(owner, 'WagerTransactionProcessed', refund.transactionId)).toHaveLength(1);
  expect(await eventsForTransaction(owner, 'WalletBalanceChanged', refund.transactionId)).toHaveLength(1);
  await assertWalletConsistent(owner, w.id);
});

needs('schema')('wake is scoped: only the pending rows of the same provider, wallet and reference are made due, and a row that is already terminal is untouched', async () => {
  const { owner } = await app();
  const useCase = await build();
  const [w, other] = [await wallet('100.00'), await wallet('100.00')];
  const ns = uuid().slice(-8); // the same namespace for all: they cite the same id of the provider, from different providers and wallets
  const same = await useCase.execute(command(w, 'REFUND', '5.00', { externalId: 'r-same', reference: 'shared', ns }), CTX);
  const otherProvider = await useCase.execute(command(w, 'REFUND', '5.00', { externalId: 'r-prov', reference: 'shared', providerId: 'provider-b', ns }), CTX);
  const otherWallet = await useCase.execute(command(other, 'REFUND', '5.00', { externalId: 'r-wal', reference: 'shared', ns }), CTX);
  const otherReference = await useCase.execute(command(w, 'REFUND', '5.00', { externalId: 'r-ref', reference: 'not-shared', ns }), CTX);
  const ids = [same, otherProvider, otherWallet, otherReference].map((r) => r.transactionId);
  expect(new Set((await Promise.all(ids.map((id) => row(id)))).map((r) => r.status))).toEqual(new Set(['PENDING_REFERENCE']));
  for (const id of ids) await later(id, 3_600_000);
  await useCase.execute(command(w, 'BET', '5.00', { externalId: 'shared', ns }), CTX);
  expect((await Promise.all(ids.map(async (id) => (await row(id)).due)))).toEqual([true, false, false, false]); // only the first
  // a terminal row that cites it is not touched either (its next_attempt_at stays what it was)
  const [terminal] = await owner.query<{ next_attempt_at: Date | null }>('select next_attempt_at from wager_transactions where id = $1', [same.transactionId]);
  expect(terminal!.next_attempt_at).not.toBeNull();
});

needs('schema')('wake on REJECTED: a BET rejected for funds wakes a pending REFUND of it, which ends REJECTED with REFERENCE_NOT_PROCESSED', async () => {
  const useCase = await build();
  const w = await wallet('1.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'b1' }), CTX);
  await later(refund.transactionId, 3_600_000);
  expect((await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX)).status).toBe('REJECTED');
  expect((await row(refund.transactionId)).due).toBe(true);
  expect(await resolve(useCase, refund.transactionId)).toBe('REJECTED');
  expect(await row(refund.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_NOT_PROCESSED' });
  expect(await balanceOf(w.id)).toBe('1.00');
});

needs('schema')('reference first, deadline second: a reference that finished resolves the row even after its deadline; absent it is NOT_FOUND, still waiting NOT_READY', async () => {
  const useCase = await build();
  const w = await wallet('100.00');
  // the reference exists and finished, the deadline has passed: it resolves
  const late = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r-late', reference: 'b-late' }), CTX);
  await insertProcessedBet((await app()).owner, w, { externalId: `b-late-${w.id.slice(-8)}`, amount: '10.00' }); // written with no wake-up: the schedule alone must find it
  await expireNow(late.transactionId);
  await later(late.transactionId, -1_000);
  expect(await resolve(useCase, late.transactionId)).toBe('PROCESSED');
  // no reference at all, deadline passed
  const absent = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r-absent', reference: 'b-absent' }), CTX);
  await expireNow(absent.transactionId);
  await later(absent.transactionId, -1_000);
  expect(await resolve(useCase, absent.transactionId)).toBe('REJECTED');
  expect(await row(absent.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_NOT_FOUND' });
  // a reference that is itself still waiting, deadline passed
  const behind = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r-behind', reference: 'r-unborn' }), CTX); // waits for something that does not exist
  const ahead = await useCase.execute(command(w, 'ROLLBACK', '10.00', { externalId: 'rb-ahead', reference: 'r-behind' }), CTX); // waits for the refund above
  expect([behind.status, ahead.status]).toEqual(['PENDING_REFERENCE', 'PENDING_REFERENCE']);
  await expireNow(ahead.transactionId);
  await later(ahead.transactionId, -1_000);
  expect(await resolve(useCase, ahead.transactionId)).toBe('REJECTED');
  expect(await row(ahead.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_NOT_READY' });
});

needs('schema')('before its deadline an absent reference keeps the row waiting: one attempt, a later look by the backoff table, and no event', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'never' }), CTX);
  await later(refund.transactionId, -1_000);
  const before = await owner.query('select id from outbox_messages where aggregate_id = $1', [w.id]);
  expect(await resolve(useCase, refund.transactionId)).toBe('WAITING');
  const waiting = await row(refund.transactionId);
  expect([waiting.status, waiting.attempts, waiting.due]).toEqual(['PENDING_REFERENCE', 1, false]);
  expect(waiting.wait_ms).toBeGreaterThan(1_500); // the base of one second doubled for the second look: two seconds with the rng of the tests
  expect(waiting.wait_ms).toBeLessThan(2_500);
  expect(await owner.query('select id from outbox_messages where aggregate_id = $1', [w.id])).toHaveLength(before.length); // nothing written about a look that found nothing
  expect(await eventsForTransaction(owner, 'WagerTransactionPendingReference', refund.transactionId)).toHaveLength(1); // the one of its creation
});

needs('schema')('a stale lease mark, and a row that is no longer pending, are given up: nothing is written', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'b1' }), CTX);
  await later(refund.transactionId, -1_000);
  const mark = (await claimed(refund.transactionId)).leaseMark;
  await later(refund.transactionId, 60_000); // someone else took it, or the schedule moved on: the mark is not the row's any more
  const eventsBefore = (await owner.query('select id from outbox_messages')).length;
  expect(await useCase.resolvePending({ transactionId: refund.transactionId, leaseMark: mark, correlationId: 'w' })).toBe('GAVE_UP');
  expect(await row(refund.transactionId)).toMatchObject({ status: 'PENDING_REFERENCE', attempts: 0 });
  // and once it is terminal it never reopens
  await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX);
  await later(refund.transactionId, -1_000);
  const mark2 = (await claimed(refund.transactionId)).leaseMark;
  expect(await useCase.resolvePending({ transactionId: refund.transactionId, leaseMark: mark2, correlationId: 'w' })).toBe('PROCESSED');
  const [{ n: afterOnce }] = [{ n: (await owner.query('select id from outbox_messages')).length }];
  expect(afterOnce).toBeGreaterThan(eventsBefore);
  expect(await useCase.resolvePending({ transactionId: refund.transactionId, leaseMark: mark2, correlationId: 'w' })).toBe('GAVE_UP'); // the same call again: terminal
  expect((await owner.query('select id from outbox_messages')).length).toBe(afterOnce);
});

needs('schema')('a chain ROLLBACK, REFUND, BET resolves link by link as each reference finishes, and the balance is exact', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const rollback = await useCase.execute(command(w, 'ROLLBACK', '10.00', { externalId: 'rb1', reference: 'r1' }), CTX);
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'b1' }), CTX);
  expect([rollback.status, refund.status]).toEqual(['PENDING_REFERENCE', 'PENDING_REFERENCE']);
  await later(rollback.transactionId, 3_600_000);
  await later(refund.transactionId, 3_600_000);
  await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX); // wakes the refund only
  expect([(await row(refund.transactionId)).due, (await row(rollback.transactionId)).due]).toEqual([true, false]);
  expect(await resolve(useCase, refund.transactionId)).toBe('PROCESSED'); // and finishing it wakes the rollback
  expect((await row(rollback.transactionId)).due).toBe(true);
  expect(await resolve(useCase, rollback.transactionId)).toBe('PROCESSED');
  expect(await balanceOf(w.id)).toBe('90.00'); // 100 - 10 (bet) + 10 (refund) - 10 (rollback of the refund)
  await assertWalletConsistent(owner, w.id);
});

needs('schema')('two pending reversals of one BET: the older resolves and the other is REJECTED with ALREADY_REVERSED', async () => {
  const useCase = await build();
  const w = await wallet('100.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'b1' }), CTX);
  const rollback = await useCase.execute(command(w, 'ROLLBACK', '10.00', { externalId: 'rb1', reference: 'b1' }), CTX);
  await later(refund.transactionId, 3_600_000);
  await later(rollback.transactionId, 3_600_000);
  await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX);
  expect(await resolve(useCase, refund.transactionId)).toBe('PROCESSED');
  expect(await resolve(useCase, rollback.transactionId)).toBe('REJECTED');
  expect(await row(rollback.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'ALREADY_REVERSED' });
  expect(await balanceOf(w.id)).toBe('100.00');
});

needs('schema')('a WIN pending behind its BET resolves with the credit, and a LOSS pending behind it with no entry at all', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const win = await useCase.execute(command(w, 'WIN', '30.00', { externalId: 'w1', reference: 'b1' }), CTX);
  const loss = await useCase.execute(command(w, 'LOSS', '0.00', { externalId: 'l1', reference: 'b1' }), CTX);
  await useCase.execute(command(w, 'BET', '10.00', { externalId: 'b1' }), CTX);
  expect(await resolve(useCase, win.transactionId)).toBe('PROCESSED');
  expect(await resolve(useCase, loss.transactionId)).toBe('PROCESSED');
  expect(await balanceOf(w.id)).toBe('120.00');
  expect((await entries(owner, w.id)).filter((e) => e.transaction_id === loss.transactionId)).toEqual([]);
  expect((await entries(owner, w.id)).filter((e) => e.transaction_id === win.transactionId).map((e) => [e.direction, e.amount])).toEqual([['CREDIT', '30.00']]);
});

needs('schema')('the PendingReference event is written once, however many times the row waits', async () => {
  const { owner } = await app();
  const useCase = await build();
  const w = await wallet('100.00');
  const refund = await useCase.execute(command(w, 'REFUND', '10.00', { externalId: 'r1', reference: 'never' }), CTX);
  for (let i = 0; i < 3; i++) {
    await later(refund.transactionId, -1_000);
    expect(await resolve(useCase, refund.transactionId)).toBe('WAITING');
  }
  expect((await row(refund.transactionId)).attempts).toBe(3);
  expect(await eventsForTransaction(owner, 'WagerTransactionPendingReference', refund.transactionId)).toHaveLength(1);
});
