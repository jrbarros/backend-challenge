// A-2, "no test ends early without an assertion": a guard of the shape `if (...) return;` in a spec is how a test passes without having looked
// at anything (the capability mechanism exists so that a test that cannot run is skipped and counted, never passed empty). The scan reads the
// integration, concurrency and chaos specs, and a planted file shows that it sees what it looks for.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { findEarlyReturns, listSources } from "../support/source-scan";

const ROOT = new URL("../..", import.meta.url).pathname;
const FOLDERS = ["test/integration", "test/concurrency", "test/chaos"];

test("no spec of integration, concurrency or chaos returns early from behind a guard", () => {
  const files = FOLDERS.flatMap((folder) => listSources(`${ROOT}${folder}`));
  expect(files.length).toBeGreaterThan(40); // the scan looks at the specs, not at an empty folder
  const found = files.flatMap((file) =>
    findEarlyReturns(readFileSync(file, "utf8")).map(
      (line) => `${file.slice(ROOT.length)}: ${line}`,
    ),
  );
  expect(found).toEqual([]);
});

test("negative control: the scan sees the three shapes of an early return, and leaves alone a return with a value, a helper that ends and a comment", () => {
  const planted = [
    "test('a', async () => {",
    "  if (!process.env.RUN_SLOW) return;",
    "  if (rows.length === 0) { return; }",
    "  if (!found)",
    "    return;",
    "  // if (x) return;",
    "  const first = (xs: number[]) => {",
    "    if (xs.length === 0) return undefined;",
    "    return xs[0];",
    "  };",
    "  const once = async () => {",
    "    if (res.status === 200) confirmed.push(res);",
    "    return;",
    "  };",
    "  expect(first([1])).toBe(1);",
    "});",
  ].join("\n");
  expect(findEarlyReturns(planted)).toEqual([
    "if (!process.env.RUN_SLOW) return;",
    "if (rows.length === 0) { return; }",
    "if (!found)",
  ]);
});
