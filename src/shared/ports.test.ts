import { expect, test } from "bun:test";
import { systemClock, uuidV7 } from "./ports";

test("uuidV7 gives lowercase version 7 uuids, each different", () => {
  const ids = Array.from({ length: 50 }, () => uuidV7.next());
  for (const id of ids)
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  expect(new Set(ids).size).toBe(50);
});

test("systemClock is the time now", () => {
  expect(Math.abs(systemClock.now().getTime() - Date.now())).toBeLessThan(1000);
});
