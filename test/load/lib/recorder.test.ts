import { expect, test } from "bun:test";
import { PhaseRecorder, settle } from "./recorder";

const outcome = (
  kind: "ok" | "business" | "conflict" | "backpressure" | "error",
  status = 200,
) => ({ kind, status });

test("a 409 is a conflict only when the scenario expected one, otherwise it is an error", () => {
  expect(settle(outcome("conflict", 409), true)).toBe("conflict");
  expect(settle(outcome("conflict", 409), false)).toBe("error");
});

test("a conflict that was expected and did not come is an error, whatever the success was", () => {
  expect(settle(outcome("ok", 201), true)).toBe("error");
  expect(settle(outcome("business", 422), true)).toBe("error");
});

test("everything else keeps its kind, expected conflict or not", () => {
  for (const expected of [true, false]) {
    expect(settle(outcome("backpressure", 503), expected)).toBe("backpressure");
    expect(settle(outcome("error", 500), expected)).toBe("error");
  }
  expect(settle(outcome("ok", 201), false)).toBe("ok");
  expect(settle(outcome("business", 422), false)).toBe("business");
});

test("the summary counts every kind, takes the percentiles of the answers that did their job and the throughput from ok alone", () => {
  const r = new PhaseRecorder();
  for (const ms of [10, 20, 30, 40]) r.record("ok", ms);
  for (let i = 0; i < 4; i++) r.record("conflict", 5);
  r.record("business", 1_000); // each kind that is timed leaves its mark on a different number below
  r.record("backpressure", 2_000); // not a latency of the service
  r.record("error", 5_000); // a timeout is not a latency either
  const s = r.summary(2_000);
  expect(s.byKind).toEqual({
    ok: 4,
    business: 1,
    conflict: 4,
    backpressure: 1,
    error: 1,
  });
  expect(s.requests).toBe(11);
  expect(s.throughputOk).toBe(2); // 4 ok in 2 s
  expect(s.errorRate).toBe(1 / 11);
  expect([s.p50, s.max]).toEqual([10, 1_000]); // [5, 5, 5, 5, 10, 20, 30, 40, 1000]
});

test("with nothing recorded the summary has no percentiles and no division by zero", () => {
  const s = new PhaseRecorder().summary(1_000);
  expect(s).toMatchObject({
    requests: 0,
    throughputOk: 0,
    errorRate: 0,
    byKind: { ok: 0, business: 0, conflict: 0, backpressure: 0, error: 0 },
  });
  for (const p of [s.p50, s.p95, s.p99, s.p999, s.max]) expect(p).toBeNaN();
});

test("only errors: error rate 1, throughput 0, percentiles NaN", () => {
  const r = new PhaseRecorder();
  for (let i = 0; i < 5; i++) r.record("error", 100);
  const s = r.summary(1_000);
  expect([s.errorRate, s.throughputOk]).toEqual([1, 0]);
  expect(s.p99).toBeNaN();
});

test("p999 is the 99.9th percentile of the answers", () => {
  const r = new PhaseRecorder();
  for (let i = 1; i <= 1000; i++) r.record("ok", i);
  const s = r.summary(1_000);
  expect([s.p50, s.p95, s.p99, s.p999, s.max]).toEqual([
    500, 950, 990, 999, 1000,
  ]);
});

// "Error rate 0.00%" made a run invalid and said nothing of why: two requests in 67 580. What an error was is the first thing to know.
test("the summary says what the errors were, each cause with how many, and nothing of the answers that were not errors", () => {
  const r = new PhaseRecorder();
  r.record("ok", 10, "HTTP 201");
  r.record("error", 0, "sem resposta: ECONNRESET");
  r.record("backpressure", 3, "HTTP 503 WALLET_BUSY");
  r.record("error", 12, "HTTP 500 INTERNAL_ERROR");
  r.record("error", 0, "sem resposta: ECONNRESET");
  expect(r.summary(1_000).errors).toEqual({
    "sem resposta: ECONNRESET": 2,
    "HTTP 500 INTERNAL_ERROR": 1,
  });
  expect(new PhaseRecorder().summary(1_000).errors).toEqual({});
});
