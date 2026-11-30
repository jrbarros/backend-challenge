// The failure hooks of the contract with the tests (TEST-DESIGN section 3): places where the app can be told, through FAULT_INJECTION, to fail
// on purpose, so that a test can prove what is left behind. They exist only when NODE_ENV is `test`: the configuration refuses the variable in
// any other environment, and this class refuses to be built with a point there, so a hook cannot be reached by one mistake in one place.
import type { FaultPoint } from "./fault-points";

// An error that nothing else in the service throws, so a test can tell the hook from a real failure.
export class InjectedFault extends Error {
  constructor(readonly point: FaultPoint) {
    super(`injected fault: ${point}`);
    this.name = "InjectedFault";
  }
}

export class FaultInjector {
  private readonly point?: FaultPoint;

  constructor(o: { point?: FaultPoint; nodeEnv: string }) {
    if (o.point !== undefined && o.nodeEnv !== "test") {
      throw new Error(
        `FAULT_INJECTION is set to "${o.point}" but NODE_ENV is "${o.nodeEnv}": failure hooks exist only when NODE_ENV is test`,
      );
    }
    this.point = o.point;
  }

  // Called at the place the point names. Nothing happens unless it is the point that was configured.
  //   fail_before_commit               throws inside the financial transaction, last statement: everything rolls back and the message returns
  //   crash_after_commit_before_ack    the consumer, after the commit and before DeleteMessage: the process dies, the message comes back
  //   crash_after_send_before_mark     the publisher, after the send and before marking the event published: the event is sent again
  hit(point: FaultPoint): void {
    if (this.point !== point) return;
    if (point === "fail_before_commit") throw new InjectedFault(point);
    process.kill(process.pid, "SIGKILL");
  }
}
