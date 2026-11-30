import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { FAULT_POINTS } from "./fault-points";
import { FaultInjector, InjectedFault } from "./fault-injector";

// process.kill is stood in for in every test that could reach it: a hook that works kills the process that runs the tests.
let kill: ReturnType<typeof spyOn<typeof process, "kill">>;
beforeEach(() => {
  kill = spyOn(process, "kill").mockImplementation(() => true);
});
afterEach(() => kill.mockRestore());

test("with no point configured every hook is a no-op", () => {
  const faults = new FaultInjector({ nodeEnv: "production" });
  for (const point of FAULT_POINTS)
    expect(() => faults.hit(point)).not.toThrow();
  expect(kill).not.toHaveBeenCalled();
});

test("fail_before_commit throws InjectedFault, only when it is the point configured", () => {
  const faults = new FaultInjector({
    point: "fail_before_commit",
    nodeEnv: "test",
  });
  expect(() => faults.hit("fail_before_commit")).toThrow(InjectedFault);
  try {
    faults.hit("fail_before_commit");
  } catch (error) {
    expect([(error as InjectedFault).point, (error as Error).message]).toEqual([
      "fail_before_commit",
      "injected fault: fail_before_commit",
    ]);
  }
  expect(() => faults.hit("crash_after_commit_before_ack")).not.toThrow();
  expect(() => faults.hit("crash_after_send_before_mark")).not.toThrow();
  expect(kill).not.toHaveBeenCalled();
});

test("the two crash points kill the process with SIGKILL, each only when it is the one configured", () => {
  for (const point of [
    "crash_after_commit_before_ack",
    "crash_after_send_before_mark",
  ] as const) {
    kill.mockClear();
    const faults = new FaultInjector({ point, nodeEnv: "test" });
    for (const other of FAULT_POINTS.filter((p) => p !== point))
      faults.hit(other);
    expect(kill).not.toHaveBeenCalled();
    faults.hit(point);
    expect(kill.mock.calls).toEqual([[process.pid, "SIGKILL"]]);
  }
});

test("a point with NODE_ENV other than test is refused at construction, with a message that names the variable; no point is fine anywhere", () => {
  for (const nodeEnv of ["production", "development", ""]) {
    expect(
      () => new FaultInjector({ point: "fail_before_commit", nodeEnv }),
    ).toThrow(/FAULT_INJECTION.*fail_before_commit/);
    expect(() => new FaultInjector({ nodeEnv })).not.toThrow();
  }
});
