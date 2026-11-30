import { expect, test } from "bun:test";
import { DatabaseAdmission } from "./admission";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const gate = (maxWaitMs = 50) =>
  new DatabaseAdmission({ maxInFlight: 1, maxQueue: 1, maxWaitMs });

test("a bounded global queue serves different operations in order and refuses overflow before running it", async () => {
  const admission = gate();
  const held = deferred();
  const order: string[] = [];
  const first = admission.run(async () => {
    order.push("first");
    await held.promise;
  });
  const second = admission.run(async () => {
    order.push("second");
    return 42;
  });
  let ran = false;
  const error = await admission
    .run(async () => {
      ran = true;
    })
    .catch((e) => e);
  expect([error.code, error.status, error.retryable, ran]).toEqual([
    "SERVICE_BUSY",
    503,
    true,
    false,
  ]);
  expect(order).toEqual(["first"]);
  expect(admission.state).toEqual({ active: 1, queued: 1 });
  held.resolve();
  await first;
  expect(await second).toBe(42);
  expect(order).toEqual(["first", "second"]);
  expect(admission.state).toEqual({ active: 0, queued: 0 });
});

test("a timed out operation is removed and can never execute after a slot becomes free", async () => {
  const admission = gate(20);
  const held = deferred();
  const first = admission.run(() => held.promise);
  let ran = false;
  const error = await admission
    .run(async () => {
      ran = true;
    })
    .catch((e) => e);
  expect([error.code, ran, admission.state.queued]).toEqual([
    "SERVICE_BUSY",
    false,
    0,
  ]);
  const next = admission.run(async () => "next");
  held.resolve();
  await first;
  expect(await next).toBe("next");
  expect(ran).toBe(false);
});

test("expired work is refused even when the event loop delayed its timeout callback", async () => {
  const admission = gate(10);
  const held = deferred();
  const first = admission.run(() => held.promise);
  let ran = false;
  const second = admission
    .run(async () => {
      ran = true;
    })
    .catch((e) => e);
  const until = performance.now() + 25;
  while (performance.now() < until) {
    /* delay timers deliberately */
  }
  held.resolve();
  await first;
  expect((await second).code).toBe("SERVICE_BUSY");
  expect(ran).toBe(false);
});

test("a failed operation returns its slot and closing rejects queued work without interrupting the owner", async () => {
  const admission = gate();
  await expect(
    admission.run(async () => {
      throw new Error("domain");
    }),
  ).rejects.toThrow("domain");
  const held = deferred();
  const first = admission.run(() => held.promise);
  const second = admission.run(async () => "never").catch((e) => e);
  admission.close();
  expect((await second).code).toBe("SERVICE_BUSY");
  expect((await admission.run(async () => "never").catch((e) => e)).code).toBe(
    "SERVICE_BUSY",
  );
  held.resolve();
  await first;
  expect(admission.state).toEqual({ active: 0, queued: 0 });
});
