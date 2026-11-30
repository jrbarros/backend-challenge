// The places where the app can be told to fail on purpose, through FAULT_INJECTION (TEST-DESIGN section 3, the contract with the tests).
// The test suite keeps the same list in test/support/fault-points.ts; a test checks that the two agree.
export const FAULT_POINTS = [
  "fail_before_commit",
  "crash_after_commit_before_ack",
  "crash_after_send_before_mark",
] as const;
export type FaultPoint = (typeof FAULT_POINTS)[number];
