import { expect, test } from "bun:test";
import {
  expiryOutcome,
  pendingBackoffMs,
  pendingExpiresAt,
  type PendingTimings,
  transientBackoffSeconds,
  withRecoveryGrace,
} from "./retry-policy";

const timings: PendingTimings = {
  ttlMs: 3_600_000,
  backoffBaseMs: 1_000,
  backoffCapMs: 300_000,
};
const full = () => 1; // the whole delay
const half = () => 0; // the lower end of the jitter

test("the pending backoff doubles from the base and stops at the cap", () => {
  const delays = Array.from({ length: 11 }, (_, attempt) =>
    pendingBackoffMs(attempt, timings, full),
  );
  expect(delays).toEqual([
    1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
    300_000, 300_000,
  ]);
  expect(pendingBackoffMs(1_000, timings, full)).toBe(300_000); // 2^1000 overflows to Infinity: still the cap
});

test("the jitter keeps the delay between half of it and all of it", () => {
  for (const attempt of [0, 3, 9]) {
    const whole = pendingBackoffMs(attempt, timings, full);
    expect(pendingBackoffMs(attempt, timings, half)).toBe(whole / 2);
    for (const r of [0.1, 0.5, 0.99]) {
      const d = pendingBackoffMs(attempt, timings, () => r);
      expect(d).toBeGreaterThanOrEqual(whole / 2);
      expect(d).toBeLessThanOrEqual(whole);
    }
  }
});

test("a delay is a whole number of milliseconds", () => {
  expect(
    Number.isInteger(
      pendingBackoffMs(0, { ...timings, backoffBaseMs: 333 }, () => 0.37),
    ),
  ).toBe(true);
});

test("the deadline is the creation time plus the ttl", () => {
  expect(
    pendingExpiresAt(new Date("2026-11-29T10:00:00.000Z"), 3_600_000),
  ).toEqual(new Date("2026-11-29T11:00:00.000Z"));
});

test("the recovery grace gives a near deadline time to be met and never shortens a far one", () => {
  const now = new Date("2026-11-29T10:00:00.000Z");
  expect(
    withRecoveryGrace(new Date("2026-11-29T09:00:00.000Z"), now, 600_000),
  ).toEqual(new Date("2026-11-29T10:10:00.000Z")); // already expired: ten minutes more
  expect(
    withRecoveryGrace(new Date("2026-11-29T10:05:00.000Z"), now, 600_000),
  ).toEqual(new Date("2026-11-29T10:10:00.000Z")); // about to expire
  expect(
    withRecoveryGrace(new Date("2026-11-29T11:00:00.000Z"), now, 600_000),
  ).toEqual(new Date("2026-11-29T11:00:00.000Z")); // far: unchanged
});

// the reference is judged before the deadline (DESIGN 6.6)
test("expiryOutcome: a finished reference always resolves, even after the deadline; before it, anything else keeps waiting; after it, it says why it gives up", () => {
  const deadline = new Date("2026-11-29T10:00:00.000Z");
  const before = new Date("2026-11-29T09:59:59.000Z");
  const after = new Date("2026-11-29T10:00:01.000Z");
  expect(expiryOutcome(before, deadline, "TERMINAL")).toBe("RESOLVE");
  expect(expiryOutcome(after, deadline, "TERMINAL")).toBe("RESOLVE"); // one second late, and the reference is there: it is not rejected
  expect(expiryOutcome(before, deadline, "ABSENT")).toBe("KEEP_WAITING");
  expect(expiryOutcome(before, deadline, "NON_TERMINAL")).toBe("KEEP_WAITING");
  expect(expiryOutcome(after, deadline, "ABSENT")).toBe("REJECT_NOT_FOUND");
  expect(expiryOutcome(after, deadline, "NON_TERMINAL")).toBe(
    "REJECT_NOT_READY",
  );
  expect(expiryOutcome(deadline, deadline, "ABSENT")).toBe("REJECT_NOT_FOUND"); // at the instant itself the time is up
});

test("the transient backoff of the consumer: 2, 4, 8, 16, 32 and then 60 seconds, and a failure count below 1 is a bug", () => {
  expect(
    Array.from({ length: 12 }, (_, i) => transientBackoffSeconds(i + 1)),
  ).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60, 60, 60, 60]);
  expect(() => transientBackoffSeconds(0)).toThrow(RangeError);
  expect(() => transientBackoffSeconds(-1)).toThrow(RangeError);
  expect(() => transientBackoffSeconds(1.5)).toThrow(RangeError);
});
