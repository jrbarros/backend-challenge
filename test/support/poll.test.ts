import { expect, test } from "bun:test";
import { holdsFor, pollUntil } from "./poll";

const fast = { timeoutMs: 1_000, intervalMs: 5, description: "the thing" };

test("pollUntil returns the first value that is not false, null or undefined", async () => {
  let calls = 0;
  expect(await pollUntil(() => (++calls < 3 ? false : "ready"), fast)).toBe(
    "ready",
  );
  expect(calls).toBe(3);
  expect(await pollUntil(() => 0, fast)).toBe(0); // 0 and '' are values, not "not yet"
  expect(await pollUntil(async () => "", fast)).toBe("");
});

test("pollUntil keeps polling on null and undefined", async () => {
  const answers = [null, undefined, "up"];
  expect(await pollUntil(() => answers.shift(), fast)).toBe("up");
});

test("pollUntil retries after a thrown error", async () => {
  let calls = 0;
  const value = await pollUntil(() => {
    if (++calls < 3) throw new Error("not yet");
    return "up";
  }, fast);
  expect(value).toBe("up");
});

test("pollUntil on timeout names what it waited for and the last error", async () => {
  const failure = pollUntil(
    () => {
      throw new Error("boom 7");
    },
    { timeoutMs: 60, intervalMs: 5, description: "the widget" },
  );
  await expect(failure).rejects.toThrow(/the widget.*boom 7/s);
  await expect(
    pollUntil(() => false, {
      timeoutMs: 30,
      intervalMs: 5,
      description: "the widget",
    }),
  ).rejects.toThrow(/timed out after 30 ms waiting for: the widget$/);
});

test("pollUntil on timeout does not blame an error from an earlier attempt", async () => {
  let calls = 0;
  const error = await pollUntil(
    () => {
      if (++calls === 1) throw new Error("old news");
      return false;
    },
    { timeoutMs: 60, intervalMs: 5, description: "the widget" },
  ).catch((e: Error) => e);
  expect((error as Error).message).toContain("the widget");
  expect((error as Error).message).not.toContain("old news");
});

test("pollUntil with a zero timeout calls fn once and fails at once", async () => {
  let calls = 0;
  const t0 = Date.now();
  await expect(
    pollUntil(
      () => {
        calls++;
        return false;
      },
      { timeoutMs: 0, intervalMs: 1_000, description: "x" },
    ),
  ).rejects.toThrow(/timed out/);
  expect(calls).toBe(1);
  expect(Date.now() - t0).toBeLessThan(500);
});

test("pollUntil waits intervalMs between attempts and stops at the timeout", async () => {
  let calls = 0;
  const t0 = Date.now();
  await expect(
    pollUntil(
      () => {
        calls++;
        return false;
      },
      { timeoutMs: 200, intervalMs: 5, description: "x" },
    ),
  ).rejects.toThrow(/timed out/);
  expect(calls).toBeGreaterThan(15); // an interval that is ignored (default 50) gives about 5
  expect(calls).toBeLessThan(60); // no sleep at all gives thousands
  expect(Date.now() - t0).toBeLessThan(400);
});

test("pollUntil does not sleep past its timeout", async () => {
  const t0 = Date.now();
  await expect(
    pollUntil(() => false, {
      timeoutMs: 100,
      intervalMs: 80,
      description: "x",
    }),
  ).rejects.toThrow(/timed out/);
  expect(Date.now() - t0).toBeLessThan(140); // attempts at 0, 80 and 100 ms; a full last sleep would end at 160
});

test("pollUntil polls fast by default", async () => {
  let calls = 0;
  const t0 = Date.now();
  expect(
    await pollUntil(() => (++calls < 2 ? false : "ok"), {
      timeoutMs: 1_000,
      description: "x",
    }),
  ).toBe("ok");
  expect(Date.now() - t0).toBeLessThan(500);
});

test("holdsFor resolves after the whole duration when the condition holds", async () => {
  let checks = 0;
  const t0 = Date.now();
  await holdsFor(
    () => {
      checks++;
    },
    { durationMs: 100, intervalMs: 10 },
  );
  expect(Date.now() - t0).toBeGreaterThanOrEqual(95);
  expect(checks).toBeGreaterThanOrEqual(5); // an interval that is ignored (default 50) gives 3
  expect(checks).toBeLessThan(40); // no sleep at all gives thousands
});

test("holdsFor does not sleep past its window", async () => {
  const t0 = Date.now();
  await holdsFor(() => {}, { durationMs: 100, intervalMs: 80 });
  expect(Date.now() - t0).toBeLessThan(140); // checks at 0, 80 and 100 ms; a full last sleep would end at 160
});

test("holdsFor fails as soon as the condition breaks", async () => {
  let checks = 0;
  const t0 = Date.now();
  const failure = holdsFor(
    () => {
      if (++checks === 2) throw new Error("broke");
    },
    { durationMs: 5_000, intervalMs: 10 },
  );
  await expect(failure).rejects.toThrow("broke");
  expect(checks).toBe(2);
  expect(Date.now() - t0).toBeLessThan(1_000);
});

test("holdsFor still checks at the end of the window", async () => {
  const t0 = Date.now();
  const failure = holdsFor(
    () => {
      if (Date.now() - t0 >= 90) throw new Error("late break");
    },
    { durationMs: 100, intervalMs: 10 },
  );
  await expect(failure).rejects.toThrow("late break");
});

test("holdsFor checks once even for a zero duration", async () => {
  let checks = 0;
  await holdsFor(
    () => {
      checks++;
    },
    { durationMs: 0, intervalMs: 1_000 },
  );
  expect(checks).toBe(1);
});
