import { expect, test } from "bun:test";
import { pollUntil } from "../../support/poll";
import { keepAwake } from "./keep-awake";

// Found the hard way: a full run that took an hour had worked for seven minutes of it. The laptop was on battery with nobody at it, and it
// slept six minutes after the run began; the run died when it woke, with the connections to the database and to the queue gone.
test("on macOS the machine is told not to sleep for as long as the process lives; elsewhere nothing is started", async () => {
  const pid = keepAwake();
  if (process.platform !== "darwin") {
    expect(pid).toBeUndefined();
    return;
  }
  try {
    const held = async () =>
      new RegExp(`pid ${pid}\\(caffeinate\\).*PreventUserIdleSystemSleep`).test(
        await new Response(
          Bun.spawn(["pmset", "-g", "assertions"]).stdout,
        ).text(),
      );
    await pollUntil(held, {
      timeoutMs: 5_000,
      description:
        "the system lists the assertion of the process that was started",
    });
  } finally {
    process.kill(pid!);
  }
});
