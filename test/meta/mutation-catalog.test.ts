// The catalog of mutants (test/mutation/support.json) lives apart from the code it mutates, so a change to that code can leave a mutant
// pointing at text that is no longer there: the runner would say BAD PATTERN, but only in a run of half an hour. This says it in the suite.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

interface Mutant {
  id: string;
  file: string;
  old: string;
  new: string;
  tests?: string[];
}
const root = `${import.meta.dir}/../..`;
const catalog: Mutant[] = JSON.parse(
  readFileSync(`${root}/test/mutation/support.json`, "utf8"),
);

test("every mutant of the catalog has an id of its own", () => {
  const seen = new Set<string>();
  const repeated = catalog
    .filter((m) => seen.size === seen.add(m.id).size)
    .map((m) => m.id);
  expect(repeated).toEqual([]);
});

test("every mutant still applies: its text is in its file exactly once, and the mutant changes it", () => {
  const stale = catalog
    .filter(
      (m) =>
        readFileSync(`${root}/${m.file}`, "utf8").split(m.old).length !== 2 ||
        m.old === m.new,
    )
    .map((m) => m.id);
  expect(stale).toEqual([]); // rewrite these, or delete them if the code they mutated is gone
});

test("every test file a mutant names exists", () => {
  const missing = catalog.flatMap((m) =>
    (m.tests ?? [])
      .filter((t) => !existsSync(`${root}/${t}`))
      .map((t) => `${m.id}: ${t}`),
  );
  expect(missing).toEqual([]);
});
