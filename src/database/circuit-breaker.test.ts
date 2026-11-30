import { expect, test } from "bun:test";
import { CircuitBreaker } from "./circuit-breaker";

// A probe the test answers by hand, and real timers with cooldowns of a few milliseconds: nothing here waits for more than a fraction of a second.
function setup(o: { min?: number; max?: number } = {}) {
  const probes: { resolve(): void; reject(): void; at: number }[] = [];
  const changes: boolean[] = [];
  const breaker = new CircuitBreaker({
    minCooldownMs: o.min ?? 20,
    maxCooldownMs: o.max ?? 50,
    probe: () =>
      new Promise<void>((resolve, reject) =>
        probes.push({
          resolve,
          reject: () => reject(new Error("down")),
          at: performance.now(),
        }),
      ),
    onChange: (open) => changes.push(open),
  });
  return { breaker, probes, changes };
}
const until = async (condition: () => boolean, what: string) => {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
};

test("it starts closed with the minimum cooldown, and one infrastructure failure opens it", () => {
  const { breaker, changes, probes } = setup();
  expect([breaker.state, breaker.cooldownMs]).toEqual(["closed", 20]);
  breaker.reportInfraFailure();
  expect([breaker.state, changes, probes.length]).toEqual(["open", [true], 0]);
  breaker.dispose();
});

test("after the cooldown it is half-open and probes once; a passing probe closes it and says so", async () => {
  const { breaker, probes, changes } = setup();
  const failedAt = performance.now();
  breaker.reportInfraFailure();
  await until(() => probes.length === 1, "the probe");
  expect(breaker.state).toBe("half-open");
  expect(probes[0]!.at - failedAt).toBeGreaterThanOrEqual(15); // the cooldown, less the resolution of a timer
  probes[0]!.resolve();
  await until(() => breaker.state === "closed", "closed");
  expect(changes).toEqual([true, false]);
  breaker.dispose();
});

test("a failing probe reopens it with a doubled cooldown up to the maximum, and a passing one brings the cooldown back to the minimum", async () => {
  const { breaker, probes } = setup({ min: 20, max: 50 });
  breaker.reportInfraFailure();
  const cooldowns: number[] = [];
  for (let i = 1; i <= 3; i++) {
    await until(() => probes.length === i, `probe ${i}`);
    probes[i - 1]!.reject();
    await until(() => breaker.state === "open", "open again");
    cooldowns.push(breaker.cooldownMs);
  }
  expect(cooldowns).toEqual([40, 50, 50]); // 20 doubled, 40 doubled and capped, capped
  await until(() => probes.length === 4, "probe 4");
  probes[3]!.resolve();
  await until(() => breaker.state === "closed", "closed");
  expect(breaker.cooldownMs).toBe(20);
  breaker.dispose();
});

test("failures reported while it is open or half-open do not stack timers or probes", async () => {
  const { breaker, probes } = setup();
  for (let i = 0; i < 5; i++) breaker.reportInfraFailure();
  await until(() => probes.length === 1, "the probe");
  for (let i = 0; i < 5; i++) breaker.reportInfraFailure(); // half-open now, with the probe in flight
  await Bun.sleep(120);
  expect(probes.length).toBe(1);
  breaker.dispose();
});

test("a success while half-open closes it, and the probe that finishes afterwards is ignored; a success while closed changes nothing", async () => {
  const { breaker, probes, changes } = setup();
  breaker.reportSuccess();
  expect([breaker.state, changes]).toEqual(["closed", []]);
  breaker.reportInfraFailure();
  await until(() => probes.length === 1, "the probe");
  breaker.reportSuccess();
  expect(breaker.state).toBe("closed");
  probes[0]!.reject(); // a stale probe must not reopen what a success has closed
  await Bun.sleep(60);
  expect([breaker.state, changes, probes.length]).toEqual([
    "closed",
    [true, false],
    1,
  ]);
  breaker.dispose();
});

test("a success while open does not close it: only the probe does", async () => {
  const { breaker } = setup({ min: 200, max: 400 });
  breaker.reportInfraFailure();
  breaker.reportSuccess();
  expect(breaker.state).toBe("open");
  breaker.dispose();
});

test("whenClosed resolves at once when closed, resolves on close when open, and rejects on abort, also when it is already aborted", async () => {
  const { breaker, probes } = setup();
  await breaker.whenClosed();
  breaker.reportInfraFailure();
  let released = false;
  const waiting = breaker.whenClosed().then(() => (released = true));
  await Bun.sleep(5);
  expect(released).toBe(false);
  await until(() => probes.length === 1, "the probe");
  probes[0]!.resolve();
  await waiting;
  expect(released).toBe(true);

  breaker.reportInfraFailure();
  const controller = new AbortController();
  const aborted = breaker.whenClosed(controller.signal);
  controller.abort();
  await expect(aborted).rejects.toThrow(/abort/i);
  await expect(breaker.whenClosed(AbortSignal.abort())).rejects.toThrow(
    /abort/i,
  );
  breaker.dispose();
});

test("probeNow: a passing probe says true and closes an open breaker; a failing one says false and opens a closed one, without a second timer", async () => {
  const { breaker, probes, changes } = setup({ min: 200, max: 400 });
  const failing = breaker.probeNow();
  await until(() => probes.length === 1, "the probe");
  probes[0]!.reject();
  expect([await failing, breaker.state, changes]).toEqual([
    false,
    "open",
    [true],
  ]);
  const passing = breaker.probeNow();
  await until(() => probes.length === 2, "the second probe");
  probes[1]!.resolve();
  expect([await passing, breaker.state, changes]).toEqual([
    true,
    "closed",
    [true, false],
  ]);
  breaker.dispose();
});

test("dispose stops the timer: an open breaker that is disposed never probes", async () => {
  const { breaker, probes } = setup();
  breaker.reportInfraFailure();
  breaker.dispose();
  await Bun.sleep(80);
  expect(probes.length).toBe(0);
});

test("closes counts the times it closed and nothing else: an opening and a failed probe do not move it", async () => {
  const { breaker, probes } = setup();
  expect(breaker.closes).toBe(0);
  breaker.reportInfraFailure();
  await until(() => probes.length === 1, "probe 1");
  probes[0]!.reject();
  await until(() => breaker.state === "open", "open again");
  expect(breaker.closes).toBe(0);
  await until(() => probes.length === 2, "probe 2");
  probes[1]!.resolve();
  await until(() => breaker.state === "closed", "closed");
  expect(breaker.closes).toBe(1);
  breaker.dispose();
});
