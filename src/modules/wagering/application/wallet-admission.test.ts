import { expect, test } from "bun:test";
import { AppError } from "../../../shared/errors";
import { WalletAdmission } from "./wallet-admission";

const admission = (
  o: Partial<{ maxInFlight: number; maxQueue: number; maxWaitMs: number }> = {},
) =>
  new WalletAdmission({
    maxInFlight: 1,
    maxQueue: 200,
    maxWaitMs: 5_000,
    ...o,
  });
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};
const busy = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as AppError;

test("one request per wallet is in flight, the others wait their turn in order", async () => {
  const a = admission();
  const order: string[] = [];
  const g = gate();
  const first = a.run("w1", async () => {
    order.push("first:start");
    await g.promise;
    order.push("first:end");
  });
  const second = a.run("w1", async () => void order.push("second"));
  const third = a.run("w1", async () => void order.push("third"));
  await Bun.sleep(30);
  expect(order).toEqual(["first:start"]); // nobody else ran while it held the wallet
  g.open();
  await Promise.all([first, second, third]);
  expect(order).toEqual(["first:start", "first:end", "second", "third"]);
});

test("another wallet is never held back by a stuck one", async () => {
  const a = admission();
  const stuck = gate();
  const held = a.run("w1", () => stuck.promise);
  const started = performance.now();
  await a.run("w2", async () => "free");
  expect(performance.now() - started).toBeLessThan(100);
  stuck.open();
  await held;
});

test("a result and an error pass through, and an error frees the slot for the next", async () => {
  const a = admission();
  expect(await a.run("w1", async () => 42)).toBe(42);
  await expect(
    a.run("w1", async () => {
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  expect(await a.run("w1", async () => "next")).toBe("next");
});

test("a queue that is full says WALLET_BUSY at once and the request never runs", async () => {
  const a = admission({ maxQueue: 1 });
  const g = gate();
  const running = a.run("w1", () => g.promise);
  const waiting = a.run("w1", async () => "waited");
  let ran = false;
  const error = await busy(a.run("w1", async () => void (ran = true)));
  expect([error.code, error.status, error.retryable, ran]).toEqual([
    "WALLET_BUSY",
    503,
    true,
    false,
  ]);
  g.open();
  await running;
  expect(await waiting).toBe("waited");
});

test("a request that waits longer than the limit says WALLET_BUSY and never runs, and the one in flight is not touched", async () => {
  const a = admission({ maxWaitMs: 60 });
  const g = gate();
  const running = a.run("w1", async () => {
    await g.promise;
    return "done";
  });
  let ran = false;
  const started = performance.now();
  const error = await busy(a.run("w1", async () => void (ran = true)));
  expect([error.code, ran]).toEqual(["WALLET_BUSY", false]);
  expect(performance.now() - started).toBeGreaterThanOrEqual(50);
  expect(performance.now() - started).toBeLessThan(400);
  g.open();
  expect(await running).toBe("done");
});

test("a waiter that timed out leaves the queue: the next one is served in its place", async () => {
  const a = admission({ maxWaitMs: 40 });
  const g = gate();
  const running = a.run("w1", () => g.promise);
  const expired = busy(a.run("w1", async () => "never"));
  await expired;
  const late = a.run("w1", async () => "late");
  g.open();
  await running;
  expect(await late).toBe("late");
});

test("a wallet is forgotten once it is idle", async () => {
  const a = admission();
  await Promise.all([
    a.run("w1", async () => 1),
    a.run("w1", async () => 2),
    a.run("w2", async () => 3),
  ]);
  expect(a.size()).toBe(0);
});

test("more than one in flight when the limit says so", async () => {
  const a = admission({ maxInFlight: 2 });
  const g = gate();
  let running = 0;
  let peak = 0;
  const work = () =>
    a.run("w1", async () => {
      running++;
      peak = Math.max(peak, running);
      await g.promise;
      running--;
    });
  const all = [work(), work(), work()];
  await Bun.sleep(30);
  expect([running, peak]).toEqual([2, 2]);
  g.open();
  await Promise.all(all);
});
