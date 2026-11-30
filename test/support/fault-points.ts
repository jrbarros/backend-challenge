// The fault points the app may be told to hit through FAULT_INJECTION (TEST-DESIGN section 3, the contract between the tests and the app).
// The meta tests check that every one of them has a spec that triggers it, and that no spec asks for one that is not here.
export const FAULT_POINTS = [
  "fail_before_commit",
  "crash_after_commit_before_ack",
  "crash_after_send_before_mark",
] as const;
export type FaultPoint = (typeof FAULT_POINTS)[number];
