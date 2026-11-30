// C-4: three instances at once share the work: HTTP, SQS, worker and publisher on every one of them (TEST-DESIGN section 6).
import { expect } from 'bun:test';
import { money, range, uuid, wagerMessage } from '../support/builders';
import { needs } from '../support/caps';
import { entries, expectedEventIds, pendingOutbox } from '../support/db-queries';
import { assertWalletConsistent } from '../support/invariants';
import { pollUntil } from '../support/poll';
import { pollForAllEvents, queueDepth, sendWagerMessage } from '../support/sqs-harness';
import { bet, openWallet, useSuite } from './_setup';

const suite = useSuite();

needs('submit', 'consumer', 'outbox', 'worker', 'metrics')('C-4 three instances share the work', async () => {
  const { apis, sql, queues, cluster } = await suite();
  cluster.assertDistinctProcesses();
  const run = uuid();
  const wallets = await Promise.all(range(30).map((i) => openWallet(apis[i % 3]!, '1000.00')));

  // 10 BET of 1.00 over HTTP and 10 over SQS for each wallet: 300 + 300 operations, mixed
  // This is a burst larger than the bounded admission queue. A provider retries overload with the same key; every accepted effect is still checked below.
  const http = wallets.flatMap((w, wi) => range(10).map(async (k) => {
    const body = bet(w, '1.00', `c4-http-${run}-${wi}-${k}`);
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await apis[(wi + k + attempt) % 3]!.submit(body);
      if (response.status !== 503) return response;
      expect([response.body.errorCode, response.body.retryable, response.headers.get('retry-after')]).toEqual(['SERVICE_BUSY', true, '1']);
      await Bun.sleep(50 + (wi % 10) * 5);
    }
    throw new Error('admission never recovered for the same request');
  }));
  const sqs = wallets.flatMap((w, wi) => range(10).map((k) => sendWagerMessage(queues, wagerMessage(bet(w, '1.00', `c4-sqs-${run}-${wi}-${k}`)))));
  const [responses] = await Promise.all([Promise.all(http), Promise.all(sqs)]);
  expect(responses.filter((r) => r.status !== 201)).toEqual([]);

  await pollUntil(async () => { const d = await queueDepth(queues.commands); return d.visible + d.inFlight + d.delayed === 0; }, { timeoutMs: 90_000, intervalMs: 200, description: 'the commands queue to be drained' });
  expect((await queueDepth(queues.dlq)).visible).toBe(0);
  for (const api of apis) expect(await api.metric('wager_transactions_total')).toBeGreaterThan(0); // every instance did some of the work

  for (const w of wallets) {
    const wallet = await apis[0]!.getWallet(w.id);
    expect(wallet.balance).toEqual(money('980.00'));
    expect(wallet.version).toBe(21); // the opening credit and 20 debits
    expect(await entries(sql, w.id, 'DEBIT')).toHaveLength(20);
    await assertWalletConsistent(sql, w.id);
  }

  // the publishers got everything out: nothing pending, and the events queue holds exactly the events that were written
  await pollUntil(async () => (await pendingOutbox(sql)) === 0, { timeoutMs: 60_000, intervalMs: 200, description: 'the outbox to be published' });
  const expected = await expectedEventIds(sql);
  const events = await pollForAllEvents(queues.events, expected, { timeoutMs: 60_000 });
  expect(new Set(events.map((e) => e.eventId))).toEqual(new Set(expected));
}, 240_000);
