import { expect, test } from "bun:test";
import { watchForStalls } from "./stall-watch";

test("the longest silence between two ticks is how long the run was stopped, the one before it is stopped included", async () => {
  let jump = 0;
  const watch = watchForStalls({ everyMs: 10, now: () => Date.now() + jump });
  await Bun.sleep(40);
  jump = 945_000; // the clock of a machine that slept: sixteen minutes later at the next tick
  await Bun.sleep(40);
  expect(watch.stop()).toBeGreaterThanOrEqual(945_000);

  const atTheEnd = watchForStalls({
    everyMs: 10_000,
    now: () => Date.now() + jump,
  });
  jump += 30_000; // no tick came after it: stopping counts the time since the last one
  expect(atTheEnd.stop()).toBeGreaterThanOrEqual(20_000);
});

test("a run that was not stopped has no silence to speak of, and a late tick counts only for what it was late", async () => {
  const watch = watchForStalls({ everyMs: 10 });
  await Bun.sleep(60);
  expect(watch.stop()).toBeLessThan(1_000);
});
