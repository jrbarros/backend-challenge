// X-5: the connection pool (TEST-DESIGN section 7): killed backends give their slots back, an exhausted pool is a 503 and never a hang,
// and a dead idle client does not take the process down (the idle-client error).
import { expect } from 'bun:test';
import { money, range, uuid } from '../support/builders';
import { needs } from '../support/caps';
import { assertWalletConsistent } from '../support/invariants';
import { pollUntil } from '../support/poll';
import { holdRowLock, type SqlClient } from '../support/sql';
import { bet, openWallet } from '../concurrency/_setup';
import { APP_NAME, useChaosSuite } from './_chaos';

const suite = useChaosSuite({ instances: 1, env: { DB_POOL_MAX: '2' } });

// pg_terminate_backend on the app's backends, and only on those: they say their name (PGAPPNAME)
const killAppBackends = async (sql: SqlClient, databaseName: string, only: 'all' | 'idle' = 'all') =>
  (await sql.query<{ killed: boolean }>(
    `select pg_terminate_backend(pid) as killed from pg_stat_activity where datname = $1 and application_name = $2 and ($3 = 'all' or state = 'idle')`,
    [databaseName, APP_NAME, only],
  )).length;

needs('pool')('X-5 killed backends do not leak pool slots', async () => {
  const { apis, sql, db, cluster } = await suite();
  const run = uuid();
  const w = await openWallet(apis[0]!, '100.00');
  let killed = 0;
  for (const round of range(3)) {
    const held = await holdRowLock(db.url, 'wallets', w.id); // the app's transactions begin and wait for this row: they are mid-transaction
    const inFlight = [apis[0]!.submit(bet(w, '1.00', `x5-${run}-${round}-a`)), apis[0]!.submit(bet(w, '1.00', `x5-${run}-${round}-b`))];
    await Bun.sleep(500);
    killed += await killAppBackends(sql, db.name);
    await held.release();
    for (const r of await Promise.all(inFlight)) expect([201, 503]).toContain(r.status); // an answer, never a 500 and never a hang

    // the pool of 2 serves again within 3 s: the slots of the dead backends were given back
    await pollUntil(async () => (await apis[0]!.submit(bet(w, '1.00', `x5-${run}-${round}-ok`))).status === 201, { timeoutMs: 3_000, intervalMs: 100, description: 'the pool to serve again' });
  }
  expect(killed).toBeGreaterThanOrEqual(6); // six backends killed in the middle of a transaction, two at a time
  expect(cluster.instances[0]!.exited()).toBeNull();
  await assertWalletConsistent(sql, w.id);
}, 120_000);

needs('pool', 'submit')('X-5 an exhausted pool is a 503 and never a hang', async () => {
  const { apis, sql, db } = await suite();
  const run = uuid();
  const [a, b] = [await openWallet(apis[0]!, '100.00'), await openWallet(apis[0]!, '100.00')];
  const held = await holdRowLock(db.url, 'wallets', a.id); // two transactions on A take both slots of the pool and wait for the row
  const started = performance.now();
  const timed = async (body: ReturnType<typeof bet>) => {
    const res = await apis[0]!.submit(body);
    return { status: res.status, ms: performance.now() - started };
  };
  try {
    const onA = range(4).map((i) => timed(bet(a, '1.00', `x5-${run}-a${i}`)));
    await Bun.sleep(500);
    const onB = timed(bet(b, '1.00', `x5-${run}-b`)); // no slot left for it
    const answers = await Promise.all([...onA, onB]);
    for (const answer of answers) {
      expect(answer.status).toBe(503);
      expect(answer.ms).toBeLessThan(15_000);
    }
  } finally {
    await held.release();
  }
  await pollUntil(async () => (await apis[0]!.submit(bet(b, '1.00', `x5-${run}-after`))).status === 201, { timeoutMs: 10_000, intervalMs: 200, description: 'the app to serve again' });
  expect((await apis[0]!.getWallet(b.id)).balance).toEqual(money('99.00'));
  await assertWalletConsistent(sql, a.id);
  await assertWalletConsistent(sql, b.id);
}, 120_000);

needs('pool')('X-5 a dead idle client does not take the process down', async () => {
  const { apis, sql, db, cluster } = await suite();
  const run = uuid();
  const w = await openWallet(apis[0]!, '100.00');
  for (const i of range(4)) expect((await apis[0]!.submit(bet(w, '1.00', `x5-${run}-warm${i}`))).status).toBe(201); // the pool now holds idle clients
  expect(await killAppBackends(sql, db.name, 'idle')).toBeGreaterThan(0);
  await Bun.sleep(1_000);
  expect(cluster.instances[0]!.exited()).toBeNull();
  expect((await apis[0]!.health('live')).status).toBe(200);
  await pollUntil(async () => (await apis[0]!.submit(bet(w, '1.00', `x5-${run}-after`))).status === 201, { timeoutMs: 3_000, intervalMs: 100, description: 'the pool to serve again' });
  await assertWalletConsistent(sql, w.id);
}, 60_000);
