import { afterEach, expect, test } from "bun:test";
import {
  type Capability,
  hasCapability,
  needs,
  skippedByCapability,
} from "./caps";

const saved = process.env.CAPS;
afterEach(() => {
  if (saved === undefined) delete process.env.CAPS;
  else process.env.CAPS = saved;
});
const skips = (c: Capability) => skippedByCapability().get(c) ?? 0;

test("needs() skips unless every capability is enabled and counts the skips", () => {
  process.env.CAPS = "submit";
  const [submit, queries] = [skips("submit"), skips("queries")];
  expect(needs("submit")).toBe(test);
  expect(needs("submit", "queries")).toBe(test.skip);
  expect(skips("queries")).toBe(queries + 1);
  expect(needs("queries")).toBe(test.skip);
  expect(skips("queries")).toBe(queries + 2);
  expect(skips("submit")).toBe(submit); // an enabled capability is not blamed

  process.env.CAPS = "submit, queries";
  expect(needs("submit", "queries")).toBe(test);
  expect(skips("queries")).toBe(queries + 2);

  process.env.CAPS = "all";
  expect(needs("submit", "queries", "pool")).toBe(test);
});

test("needs() counts every missing capability of a skipped test", () => {
  process.env.CAPS = "schema";
  const [consumer, outbox] = [skips("consumer"), skips("outbox")];
  expect(needs("schema", "consumer", "outbox")).toBe(test.skip);
  expect(skips("consumer")).toBe(consumer + 1);
  expect(skips("outbox")).toBe(outbox + 1);
});

test("needs() skips everything when CAPS is unset or empty", () => {
  delete process.env.CAPS;
  expect(needs("schema")).toBe(test.skip);
  process.env.CAPS = "";
  expect(needs("schema")).toBe(test.skip);
});

test("needs() rejects a capability name it does not know instead of skipping everything", () => {
  process.env.CAPS = "submit,submti";
  expect(() => needs("submit")).toThrow(/submti/);
});

test("skippedByCapability() hands out a copy", () => {
  process.env.CAPS = "";
  needs("pool");
  const copy = skippedByCapability();
  const pool = skips("pool");
  copy.set("pool", 999);
  expect(skips("pool")).toBe(pool);
});

test("hasCapability() says whether one capability is enabled, for a spec that checks one thing more when it can", () => {
  delete process.env.CAPS;
  expect(hasCapability("metrics")).toBe(false);
  process.env.CAPS = "submit, metrics";
  expect(hasCapability("metrics")).toBe(true);
  expect(hasCapability("submit")).toBe(true);
  expect(hasCapability("pool")).toBe(false);
  process.env.CAPS = "all";
  expect(hasCapability("pool")).toBe(true);
});

test("hasCapability() refuses an unknown name in CAPS and does not count a skip", () => {
  process.env.CAPS = "submit";
  const before = skips("pool");
  expect(hasCapability("pool")).toBe(false);
  expect(skips("pool")).toBe(before);
  process.env.CAPS = "submti";
  expect(() => hasCapability("pool")).toThrow(
    /unknown capability in CAPS: submti/,
  );
});
