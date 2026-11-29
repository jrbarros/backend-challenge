import { afterEach, expect, test } from 'bun:test';
import { ApiClient } from '../support/api-client';
import { wagerBody } from '../support/builders';
import { startStubServer } from './stub-server';

const stubs: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});
async function start(o: Parameters<typeof startStubServer>[0] = {}) {
  const stub = await startStubServer(o);
  stubs.push(stub);
  return { stub, api: new ApiClient(stub.baseUrl) };
}
const open = async (api: ApiClient, balance = '100.00') => api.createWallet({ playerId: crypto.randomUUID(), initialBalance: { amount: balance, currency: 'BRL' } });

test('a wallet is created with its balance and can be read; the same player and currency again is a conflict', async () => {
  const { stub, api } = await start();
  const w = await open(api, '1000.00');
  expect(w).toMatchObject({ balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });
  expect(await api.getWallet(w.id)).toEqual(w);
  expect(stub.walletBalances()).toEqual(new Map([[w.id, '1000.00']]));
  await expect(api.createWallet({ playerId: w.playerId, initialBalance: { amount: '1.00', currency: 'BRL' } })).rejects.toMatchObject({ status: 409 });
  await expect(api.getWallet('nope')).rejects.toMatchObject({ status: 404 });
});

test('replays the same key as idempotentReplay:true, with the answer of the first time and no second effect', async () => {
  const { stub, api } = await start();
  const w = await open(api);
  const body = wagerBody({ wallet: w, kind: 'BET', amount: '25.00', externalId: 'tx-1' });
  const first = await api.submit(body);
  expect([first.status, first.body.status, first.body.idempotentReplay, first.body.balance]).toEqual([201, 'PROCESSED', false, { amount: '75.00', currency: 'BRL' }]);
  const again = await api.submit(body);
  expect([again.status, again.body.idempotentReplay, again.body.transactionId, again.body.balance]).toEqual([200, true, first.body.transactionId, { amount: '75.00', currency: 'BRL' }]);
  expect(stub.walletBalances().get(w.id)).toBe('75.00');
});

test('the same key with another payload is a conflict, and a missing key is a bad request', async () => {
  const { api } = await start();
  const w = await open(api);
  await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '25.00', externalId: 'tx-1' }));
  const other = await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '26.00', externalId: 'tx-1' }));
  expect(other.status).toBe(409);
  expect((await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '1.00' }), { key: null })).status).toBe(400);
});

test('a BET above the balance is 422 INSUFFICIENT_FUNDS with no effect, and asking again gets the same answer', async () => {
  const { stub, api } = await start();
  const w = await open(api, '10.00');
  const body = wagerBody({ wallet: w, kind: 'BET', amount: '80.00', externalId: 'tx-1' });
  const first = await api.submit(body);
  expect([first.status, first.body.status, first.body.failureCode]).toEqual([422, 'REJECTED', 'INSUFFICIENT_FUNDS']);
  const again = await api.submit(body);
  expect([again.status, again.body.failureCode, again.body.idempotentReplay]).toEqual([422, 'INSUFFICIENT_FUNDS', true]);
  expect(stub.walletBalances().get(w.id)).toBe('10.00');
});

test('WIN credits, LOSS moves nothing, and a reversal gives back what it reverses, once', async () => {
  const { stub, api } = await start();
  const w = await open(api, '100.00');
  const bet = wagerBody({ wallet: w, kind: 'BET', amount: '30.00', externalId: 'bet-1' });
  expect((await api.submit(bet)).status).toBe(201); // 70.00
  expect((await api.submit(wagerBody({ wallet: w, kind: 'WIN', amount: '5.50', externalId: 'win-1' }))).status).toBe(201); // 75.50
  expect((await api.submit(wagerBody({ wallet: w, kind: 'LOSS', amount: '9.00', externalId: 'loss-1' }))).status).toBe(201); // 75.50
  expect(stub.walletBalances().get(w.id)).toBe('75.50');
  const refund = await api.submit(wagerBody({ wallet: w, kind: 'REFUND', amount: '30.00', externalId: 'r-1', reference: 'bet-1' }));
  expect([refund.status, refund.body.balance.amount]).toEqual([201, '105.50']);
  const second = await api.submit(wagerBody({ wallet: w, kind: 'ROLLBACK', amount: '30.00', externalId: 'rb-1', reference: 'bet-1' }));
  expect([second.status, second.body.failureCode]).toEqual([422, 'ALREADY_REVERSED']);
  const missing = await api.submit(wagerBody({ wallet: w, kind: 'REFUND', amount: '1.00', externalId: 'r-2', reference: 'nowhere' }));
  expect([missing.status, missing.body.failureCode]).toEqual([422, 'REFERENCE_NOT_FOUND']);
  expect(stub.walletBalances().get(w.id)).toBe('105.50');
});

test('a BET of exactly the balance goes through, and the wallet version moves with the effects only', async () => {
  const { api } = await start();
  const w = await open(api, '10.00');
  expect((await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '10.00', externalId: 'all-in' }))).body.balance).toEqual({ amount: '0.00', currency: 'BRL' });
  expect((await api.submit(wagerBody({ wallet: w, kind: 'LOSS', amount: '1.00', externalId: 'loss' }))).status).toBe(201);
  expect((await api.getWallet(w.id)).version).toBe(2); // opened at 1, one effect
  expect((await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '0.01', externalId: 'one-cent-too-many' }))).status).toBe(422);
});

test('a reversal of a transaction of another wallet is not found, and a kind nobody knows is a bad request', async () => {
  const { api } = await start();
  const [a, b] = [await open(api), await open(api)];
  await api.submit(wagerBody({ wallet: a, kind: 'BET', amount: '5.00', externalId: 'bet-a' }));
  const foreign = await api.submit(wagerBody({ wallet: b, kind: 'REFUND', amount: '5.00', externalId: 'r-b', reference: 'bet-a' }));
  expect([foreign.status, foreign.body.failureCode]).toEqual([422, 'REFERENCE_NOT_FOUND']);
  expect((await api.submit({ ...wagerBody({ wallet: a, kind: 'BET', amount: '1.00' }), kind: 'TELEPORT' } as never)).status).toBe(400);
  expect((await api.submit({ ...wagerBody({ wallet: a, kind: 'BET', amount: '1.00' }), money: { amount: '0.00', currency: 'BRL' } })).status).toBe(400);
  expect((await api.submit({ ...wagerBody({ wallet: a, kind: 'BET', amount: '1.00' }), money: { amount: '1.00', currency: 'USD' } })).body.failureCode).toBe('CURRENCY_MISMATCH');
});

test('an unknown wallet, a body that is not a transaction and an OPENING kind are refused', async () => {
  const { api } = await start();
  const w = await open(api);
  expect((await api.submit(wagerBody({ wallet: { id: crypto.randomUUID(), playerId: 'p' }, kind: 'BET', amount: '1.00' }))).status).toBe(404);
  const opening = { ...wagerBody({ wallet: w, kind: 'BET', amount: '1.00' }), kind: 'OPENING' } as never;
  expect((await api.submit(opening)).status).toBe(400);
  const res = await fetch(`${(api as unknown as { baseUrl: string }).baseUrl}/wagering/transactions`, { method: 'POST', headers: { 'idempotency-key': 'k', 'content-type': 'application/json' }, body: '{"nope":1}' });
  expect(res.status).toBe(400);
});

test('/metrics is valid text with the names of the contract, and the counters move', async () => {
  const { api } = await start();
  const w = await open(api);
  const body = wagerBody({ wallet: w, kind: 'BET', amount: '1.00' });
  await api.submit(body);
  await api.submit(body);
  await api.submit({ ...body, money: { amount: '2.00', currency: 'BRL' } });
  expect(await api.metric('wager_transactions_total', { status: 'PROCESSED', kind: 'BET' })).toBe(1);
  expect(await api.metric('idempotent_replays_total')).toBe(1);
  expect(await api.metric('idempotency_conflicts_total')).toBe(1);
  await api.submit(wagerBody({ wallet: w, kind: 'BET', amount: '999.00', externalId: 'too-much' })); // refused for the funds
  expect(await api.metric('wager_transactions_total', { status: 'REJECTED', kind: 'BET' })).toBe(1);
  expect(await api.metric('wager_transactions_total', { status: 'PROCESSED', kind: 'BET' })).toBe(1);
  for (const name of ['circuit_breaker_open', 'outbox_lag_seconds', 'outbox_pending_total', 'dlq_messages_total', 'retries_total']) expect(await api.metric(name)).toBe(0);
});

test('a stall on the first 500 ms delays every response until then', async () => {
  const begun = performance.now();
  const { api } = await start({ stallFirstMs: 500 });
  const seen: number[] = [];
  await Promise.all([0, 1, 2].map(async () => { await api.health('live'); seen.push(performance.now() - begun); }));
  expect(Math.min(...seen)).toBeGreaterThanOrEqual(480);
  const after = performance.now();
  await api.createWallet({ playerId: 'p', initialBalance: { amount: '1.00', currency: 'BRL' } });
  expect(performance.now() - after).toBeLessThan(200); // nothing held back once the stall is over
});

test('stallFor holds the requests that come in during the next N ms until the end of it, and only those', async () => {
  const { stub, api } = await start();
  await api.health('live'); // nothing is held before
  stub.stallFor(400);
  const t0 = performance.now();
  await api.health('live');
  expect(performance.now() - t0).toBeGreaterThanOrEqual(380);
  const t1 = performance.now();
  await api.health('live');
  expect(performance.now() - t1).toBeLessThan(100); // the stall is over
});

test('latency is added to every response, fixed or from a function', async () => {
  const fixed = await start({ latencyMs: 80 });
  const t0 = performance.now();
  await fixed.api.createWallet({ playerId: 'p', initialBalance: { amount: '1.00', currency: 'BRL' } });
  expect(performance.now() - t0).toBeGreaterThanOrEqual(75);
  let calls = 0;
  const varying = await start({ latencyMs: () => (++calls === 1 ? 0 : 60) });
  await varying.api.health('live');
  const t1 = performance.now();
  await varying.api.health('live');
  expect(performance.now() - t1).toBeGreaterThanOrEqual(55);
  expect(calls).toBe(2);
});

test('failRate 1 answers every request with a 500, and 0 never does', async () => {
  const broken = await start({ failRate: 1 });
  expect((await broken.api.health('live')).status).toBe(500);
  expect((await broken.api.submit(wagerBody({ wallet: { id: 'w', playerId: 'p' }, kind: 'BET', amount: '1.00' }))).status).toBe(500);
  const fine = await start({ failRate: 0 });
  expect((await fine.api.health('live')).status).toBe(200);
});

test('health answers, an unknown path is a 404, and close() frees the port', async () => {
  const { stub, api } = await start();
  expect(await api.health('live')).toEqual({ status: 200, body: { status: 'ok' } });
  expect((await fetch(`${stub.baseUrl}/nowhere`)).status).toBe(404);
  await stub.close();
  await expect(fetch(`${stub.baseUrl}/health/live`)).rejects.toThrow();
});
