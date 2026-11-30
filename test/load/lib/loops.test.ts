import { expect, test } from "bun:test";
import { Histogram } from "./histogram";
import { runClosedLoop, runOpenLoop } from "./loops";

// A clock that only moves when somebody sleeps: no real time passes, and nothing drifts.
const virtualClock = (extraPerSleep = 0) => {
  const clock = { t: 1_000 };
  return {
    clock,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms + extraPerSleep;
    },
  };
};

test("open loop launches at the planned rate and does not wait for slow sends", async () => {
  const { clock, now, sleep } = virtualClock();
  const start = clock.t;
  const intended: number[] = [];
  const result = await runOpenLoop({
    ratePerSec: 100,
    durationMs: 1_000,
    send: (at) => {
      intended.push(at);
      return new Promise<void>(() => {}); // never answers
    },
    now,
    sleep,
  });
  expect(result).toEqual({ sent: 100, maxScheduleLagMs: 0 });
  expect(intended).toEqual(
    Array.from({ length: 100 }, (_, i) => start + i * 10),
  );
});

test("open loop launches the sends it is behind on at once, and reports how late the latest one was", async () => {
  const { now, sleep } = virtualClock(30); // every sleep takes 30 ms longer than asked
  const lateBy: number[] = [];
  const result = await runOpenLoop({
    ratePerSec: 10,
    durationMs: 1_000,
    send: async (at) => void lateBy.push(now() - at),
    now,
    sleep,
  });
  expect(result.sent).toBe(10); // none dropped for being late
  expect(result.maxScheduleLagMs).toBeGreaterThanOrEqual(30);
  expect(result.maxScheduleLagMs).toBe(Math.max(...lateBy));
});

test("open loop behind by more than a slot sleeps only for the slots it can still wait for, and the lag is the largest, not the last", async () => {
  const { now, sleep } = virtualClock(250); // every sleep overshoots by 250 ms, more than the 100 ms between slots
  const slept: number[] = [];
  const lateBy: number[] = [];
  const result = await runOpenLoop({
    ratePerSec: 10,
    durationMs: 1_000,
    send: async (at) => void lateBy.push(now() - at),
    now,
    sleep: async (ms) => {
      slept.push(ms);
      await sleep(ms);
    },
  });
  expect(result.sent).toBe(10);
  expect(slept.every((ms) => ms > 0)).toBe(true); // a slot that is already late goes out without a sleep
  expect(slept.length).toBeLessThan(9);
  expect(result.maxScheduleLagMs).toBe(Math.max(...lateBy));
  expect(lateBy.at(-1)).toBeLessThan(result.maxScheduleLagMs); // the worst moment was not the last
});

test("open loop never launches before the instant it planned, even when a sleep wakes up early", async () => {
  const clock = { t: 1_000 };
  const now = () => clock.t;
  const sleep = async (ms: number) => {
    clock.t += ms / 2;
  }; // wakes up after half of what it was asked
  const early: number[] = [];
  const result = await runOpenLoop({
    ratePerSec: 10,
    durationMs: 1_000,
    send: async (at) => void early.push(at - now()),
    now,
    sleep,
  });
  expect(result.sent).toBe(10);
  expect(Math.max(...early)).toBeLessThanOrEqual(0); // every launch at or after its instant
  expect(result.maxScheduleLagMs).toBeGreaterThanOrEqual(0);
});

test("open loop sends nothing when the duration holds no slot, and a fraction of a slot is not one", async () => {
  const { now, sleep } = virtualClock();
  const send = () => Promise.resolve();
  expect(
    (await runOpenLoop({ ratePerSec: 10, durationMs: 0, send, now, sleep }))
      .sent,
  ).toBe(0);
  expect(
    (await runOpenLoop({ ratePerSec: 10, durationMs: 250, send, now, sleep }))
      .sent,
  ).toBe(2); // floor(2.5)
});

test("open loop passes on the first send that failed, once the plan is launched", async () => {
  const { now, sleep } = virtualClock();
  await expect(
    runOpenLoop({
      ratePerSec: 10,
      durationMs: 500,
      send: (at) => Promise.reject(new Error("boom")),
      now,
      sleep,
    }),
  ).rejects.toThrow("boom");
});

test("closed loop keeps `concurrency` sends in flight and waits for them", async () => {
  let inFlight = 0;
  let peak = 0;
  const result = await runClosedLoop({
    concurrency: 3,
    durationMs: 200,
    send: async () => {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(20);
      inFlight--;
    },
  });
  expect(peak).toBe(3);
  expect(inFlight).toBe(0); // it returned only after the last answer
  expect(result.sent).toBeGreaterThanOrEqual(24);
  expect(result.sent).toBeLessThanOrEqual(36);
});

test("closed loop with a clock that never reaches the end does not send", async () => {
  const result = await runClosedLoop({
    concurrency: 2,
    durationMs: 0,
    send: () => Promise.resolve(),
  });
  expect(result.sent).toBe(0);
});

test("open loop reports the stall, closed loop does not", async () => {
  // a server that holds every request until 500 ms after the test began, then answers in 5 ms
  const begin = performance.now();
  const stub = async () => {
    const wait = begin + 500 - performance.now();
    if (wait > 0) await Bun.sleep(wait);
    await Bun.sleep(5);
  };
  const open = new Histogram();
  const pending: Promise<void>[] = [];
  await runOpenLoop({
    ratePerSec: 200,
    durationMs: 1_000,
    send: (intendedAt) => {
      const p = stub().then(() => open.record(performance.now() - intendedAt)); // from when it was meant to start
      pending.push(p);
      return p;
    },
  });
  await Promise.all(pending);

  const startedClosed = performance.now();
  const stubClosed = async () => {
    const wait = startedClosed + 500 - performance.now();
    if (wait > 0) await Bun.sleep(wait);
    await Bun.sleep(5);
  };
  const closed = new Histogram();
  await runClosedLoop({
    concurrency: 1, // one stalled sample among a few hundred: under the 1% the p99 leaves out
    durationMs: 2_000,
    send: async () => {
      const t0 = performance.now();
      await stubClosed();
      closed.record(performance.now() - t0); // from when it really started
    },
  });
  expect(open.percentile(99)).toBeGreaterThanOrEqual(400);
  expect(closed.percentile(99)).toBeLessThan(100);
  expect(closed.max).toBeGreaterThanOrEqual(400); // the stall is in the data, but only for the one send that was waiting
});
