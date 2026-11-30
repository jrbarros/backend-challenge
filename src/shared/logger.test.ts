import { beforeEach, expect, test } from "bun:test";
import {
  configureLogger,
  currentCorrelationId,
  log,
  runWithCorrelation,
} from "./logger";

let lines: string[] = [];
const out = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
beforeEach(() => {
  lines = [];
  configureLogger({
    level: "info",
    instanceId: "instance-1",
    destination: { write: (line: string) => void lines.push(line) },
  });
});

test("a call writes one JSON line with the level as a word, the instance, the event and the ids it was given", () => {
  log.info({
    event: "wager_processed",
    transactionId: "t-1",
    walletId: "w-1",
    providerId: "provider-a",
    messageId: "m-1",
    correlationId: "c-1",
    durationMs: 12,
    attempt: 2,
  });
  expect(out()).toHaveLength(1);
  expect(out()[0]).toMatchObject({
    level: "info",
    instanceId: "instance-1",
    event: "wager_processed",
    transactionId: "t-1",
    walletId: "w-1",
    providerId: "provider-a",
    messageId: "m-1",
    correlationId: "c-1",
    durationMs: 12,
    attempt: 2,
  });
});

test("warn and error exist and the level filters what is below it", () => {
  configureLogger({
    level: "warn",
    instanceId: "i",
    destination: { write: (line: string) => void lines.push(line) },
  });
  log.info({ event: "quiet" });
  log.warn({ event: "careful", errorCode: "LOCK_TIMEOUT" });
  log.error({ event: "broken", errorCode: "INTERNAL_ERROR" });
  expect(out().map((l) => [l.level, l.event])).toEqual([
    ["warn", "careful"],
    ["error", "broken"],
  ]);
});

test("the correlation id of the scope is added when the call does not give one, and the call wins when it does", () => {
  runWithCorrelation("corr-scope", () => {
    log.info({ event: "in_scope" });
    log.info({ event: "explicit", correlationId: "corr-given" });
  });
  log.info({ event: "outside" });
  expect(out().map((l) => [l.event, l.correlationId])).toEqual([
    ["in_scope", "corr-scope"],
    ["explicit", "corr-given"],
    ["outside", undefined],
  ]);
});

test("two scopes running together keep their own correlation ids across awaits", async () => {
  const seen: Record<string, (string | undefined)[]> = { a: [], b: [] };
  const run = (name: "a" | "b", wait: number) =>
    runWithCorrelation(`corr-${name}`, async () => {
      seen[name]!.push(currentCorrelationId());
      await Bun.sleep(wait);
      seen[name]!.push(currentCorrelationId());
      await Bun.sleep(wait);
      seen[name]!.push(currentCorrelationId());
    });
  await Promise.all([run("a", 3), run("b", 5)]);
  expect(seen).toEqual({
    a: ["corr-a", "corr-a", "corr-a"],
    b: ["corr-b", "corr-b", "corr-b"],
  });
  expect(currentCorrelationId()).toBeUndefined();
});

test("what must not be logged cannot be: amounts, balances, players and payloads are a compile error", () => {
  // @ts-expect-error a field outside the allowed ones
  log.info({ event: "x", amount: "25.00" });
  // @ts-expect-error
  log.info({ event: "x", playerId: "p-1" });
  // @ts-expect-error
  log.info({ event: "x", balance: "1.00" });
  // @ts-expect-error
  log.info({ event: "x", payload: {} });
  expect(out()).toHaveLength(4); // they ran: the type is what protects, and the test for the logs of a running instance is in task 10
});
