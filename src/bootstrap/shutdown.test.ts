import { expect, test } from 'bun:test';
import { registerShutdown, type Stopper } from './shutdown';

const stopper = (name: string, log: string[], o: { fail?: boolean; hang?: boolean; after?: () => void } = {}): Stopper => ({
  name,
  async stop() {
    log.push(`${name}:start`);
    if (o.hang) await new Promise(() => {}); // never ends
    if (o.fail) throw new Error(`${name} could not stop`);
    log.push(`${name}:stopped`);
    o.after?.();
  },
});
const run = (stoppers: Stopper[], graceMs: number, onStart?: () => void) => {
  const exits: number[] = [];
  const shutdown = registerShutdown({ stoppers, graceMs, signals: [], exit: (code) => void exits.push(code), onStart });
  return { shutdown, exits };
};

test('the stoppers run in order, one after the other, the readiness goes first, and the exit is 0', async () => {
  const log: string[] = [];
  const { shutdown, exits } = run([stopper('consumer', log), stopper('http', log), stopper('database', log)], 1_000, () => log.push('draining'));
  await shutdown.trigger('SIGTERM');
  expect(log).toEqual(['draining', 'consumer:start', 'consumer:stopped', 'http:start', 'http:stopped', 'database:start', 'database:stopped']);
  expect(exits).toEqual([0]);
});

test('a stopper that never ends makes the watchdog exit 1 when the grace is over, and nothing after it runs', async () => {
  const log: string[] = [];
  const { shutdown, exits } = run([stopper('http', log, { hang: true }), stopper('database', log)], 80);
  const started = performance.now();
  void shutdown.trigger('SIGTERM');
  await Bun.sleep(200);
  expect(exits).toEqual([1]);
  expect(log).toEqual(['http:start']);
  expect(performance.now() - started).toBeLessThan(400);
});

test('a second signal does nothing: the stoppers run once', async () => {
  const log: string[] = [];
  const { shutdown, exits } = run([stopper('http', log)], 1_000);
  await Promise.all([shutdown.trigger('SIGTERM'), shutdown.trigger('SIGINT'), shutdown.trigger('SIGTERM')]);
  expect(log).toEqual(['http:start', 'http:stopped']);
  expect(exits).toEqual([0]);
});

test('a stopper that fails does not stop the others, and the exit is 1', async () => {
  const log: string[] = [];
  const { shutdown, exits } = run([stopper('consumer', log, { fail: true }), stopper('http', log), stopper('database', log)], 1_000);
  await shutdown.trigger('SIGTERM');
  expect(log).toEqual(['consumer:start', 'http:start', 'http:stopped', 'database:start', 'database:stopped']);
  expect(exits).toEqual([1]);
});

test('the watchdog does not fire after a stop that finished in time', async () => {
  const { shutdown, exits } = run([], 60);
  await shutdown.trigger('SIGTERM');
  await Bun.sleep(150);
  expect(exits).toEqual([0]); // and not [0, 1]
});
