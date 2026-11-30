import { afterEach, expect, test } from "bun:test";
import { waitForInfra, waitForSqs } from "./compose-wait";

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.stop(true)));

// Fake of LocalStack's readiness endpoint: answers `bodies` in order, then repeats the last one.
const fakeReady = (bodies: unknown[]) => {
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/_localstack/init/ready"
        ? Response.json(bodies[Math.min(hits++, bodies.length - 1)])
        : new Response("nope", { status: 404 }),
  });
  servers.push(server);
  return { port: server.port as number, hits: () => hits };
};

test("waitForSqs keeps polling until the endpoint says completed:true", async () => {
  const fake = fakeReady([
    { completed: false },
    { completed: false },
    { completed: true },
  ]);
  await waitForSqs(fake.port, 5_000);
  expect(fake.hits()).toBe(3);
});

test("waitForSqs does not accept a body without completed:true", async () => {
  const fake = fakeReady([{ scripts: [] }]);
  await expect(waitForSqs(fake.port, 400)).rejects.toThrow(
    /compose stack is down/,
  );
});

test("waitForInfra names the fix when nothing answers", async () => {
  await expect(
    waitForInfra({ pgPort: 1, sqsPort: 1, timeoutMs: 400 }),
  ).rejects.toThrow(/docker compose -f docker-compose\.test\.yml up -d --wait/);
});

test("waitForInfra needs both services: a ready SQS is not enough", async () => {
  const fake = fakeReady([{ completed: true }]);
  await expect(
    waitForInfra({ pgPort: 1, sqsPort: fake.port, timeoutMs: 400 }),
  ).rejects.toThrow(/postgres :1/);
});
