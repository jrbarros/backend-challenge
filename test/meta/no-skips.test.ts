// "Nothing skipped" is checked by a script (`bun run test:all`): the whole suite with every capability, and a verdict that fails on one skipped
// test as on one failed. Here: the reading of the runner's summary, which the verdict stands on, and that the repository is set up for it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSummary } from "../../scripts/check-no-skips";

const ROOT = new URL("../..", import.meta.url).pathname;

test("a summary with no skip line is zero skipped", () => {
  expect(
    parseSummary(
      "bun test v1.3.5\n\n 1041 pass\n 0 fail\n 5012 expect() calls\nRan 1041 tests across 96 files. [201.12s]\n",
    ),
  ).toEqual({ pass: 1041, skip: 0, fail: 0 });
});

test("skips and failures are read where the runner prints them, whatever else the output holds", () => {
  const output =
    '{"level":"info","event":"listening"}\n(fail) C-6 two publishers [1802.25ms]\n\n 266 pass\n 3 skip\n 1 fail\n 28894 expect() calls\nRan 270 tests across 40 files. [232.96s]\n';
  expect(parseSummary(output)).toEqual({ pass: 266, skip: 3, fail: 1 });
});

test("an output with no summary is an error, never a pass: a run that died says nothing about the tests", () => {
  expect(() => parseSummary('error: Cannot find module "./nope"\n')).toThrow(
    /no test summary/,
  );
  expect(() => parseSummary("")).toThrow(/no test summary/);
});

test("the repository is set up for it: every capability is on, and test:all runs the check", () => {
  expect(readFileSync(`${ROOT}.env.test`, "utf8").trim()).toBe("CAPS=all");
  const scripts = (
    JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  expect(scripts["test:all"]).toBe("bun scripts/check-no-skips.ts");
});
