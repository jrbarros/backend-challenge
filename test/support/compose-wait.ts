import { Client } from "pg";
import { pollUntil } from "./poll";

export const TEST_PG_PORT = 55432;
export const TEST_SQS_PORT = 14566;
export const TEST_ADMIN_URL = `postgres://postgres:postgres@127.0.0.1:${TEST_PG_PORT}/postgres`;
const DOWN =
  "Docker is not running or the compose stack is down: run `docker compose -f docker-compose.test.yml up -d --wait`";

const until = async (
  what: string,
  timeoutMs: number,
  probe: () => Promise<boolean>,
): Promise<void> => {
  await pollUntil(probe, {
    timeoutMs,
    intervalMs: 200,
    description: `${what}. ${DOWN}`,
  });
};
export const waitForPg = (port = TEST_PG_PORT, timeoutMs = 60_000) =>
  until(`postgres :${port}`, timeoutMs, async () => {
    const c = new Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "postgres",
      database: "postgres",
    });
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

export const waitForInfra = async (
  o: { pgPort?: number; sqsPort?: number; timeoutMs?: number } = {},
) => {
  await Promise.all([
    waitForPg(o.pgPort, o.timeoutMs),
    waitForSqs(o.sqsPort, o.timeoutMs),
  ]);
};
