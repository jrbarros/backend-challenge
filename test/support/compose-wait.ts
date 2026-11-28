import { Client } from 'pg';

export const TEST_PG_PORT = 55432;
export const TEST_SQS_PORT = 14566;
const DOWN = 'Docker is not running or the compose stack is down: run `docker compose -f docker-compose.test.yml up -d --wait`';

// shortcut: own poll loop, replace by pollUntil once Task 2 lands it.
async function until(what: string, timeoutMs: number, probe: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`${DOWN} (${what} not ready after ${timeoutMs} ms)`);
    await Bun.sleep(200);
  }
}

// connect() resolves only after the server finished the startup handshake, so no query is needed.
export const waitForPg = (port = TEST_PG_PORT, timeoutMs = 60_000) =>
  until(`postgres :${port}`, timeoutMs, async () => {
    const c = new Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database: 'postgres' });
    await c.connect();
    await c.end();
    return true;
  });

// LocalStack answers /health before its queues can be created; init/ready is the real signal.
export const waitForSqs = (port = TEST_SQS_PORT, timeoutMs = 60_000) =>
  until(`sqs :${port}`, timeoutMs, async () => {
    const res = await fetch(`http://127.0.0.1:${port}/_localstack/init/ready`);
    return ((await res.json()) as { completed?: boolean }).completed === true;
  });

export const waitForInfra = async (o: { pgPort?: number; sqsPort?: number; timeoutMs?: number } = {}) => {
  await Promise.all([waitForPg(o.pgPort, o.timeoutMs), waitForSqs(o.sqsPort, o.timeoutMs)]);
};
