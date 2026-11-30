// Mutation check: every mutant of the catalog must make `bun test <paths>` fail.
// Usage: bun scripts/mutate.ts <catalog.json> <test paths...>   (catalog: [{ id, file, old, new, tests? }]; tests overrides the paths)
import { readFileSync, writeFileSync } from "node:fs";

type Mutant = {
  id: string;
  file: string;
  old: string;
  new: string;
  tests?: string[];
};
const [catalog, ...tests] = process.argv.slice(2);
const mutants: Mutant[] = JSON.parse(readFileSync(catalog, "utf8"));
let bad = 0;

for (const m of mutants) {
  const src = readFileSync(m.file, "utf8");
  if (src.split(m.old).length !== 2) {
    console.log(`${m.id}\tBAD PATTERN (must occur exactly once)`);
    bad++;
    continue;
  }
  writeFileSync(
    m.file,
    src.replace(m.old, () => m.new),
  );
  try {
    const killed =
      Bun.spawnSync(
        ["bun", "test", "--timeout", "5000", ...(m.tests ?? tests)],
        { stdout: "ignore", stderr: "ignore" },
      ).exitCode !== 0;
    console.log(`${m.id}\t${killed ? "killed" : "SURVIVED"}`);
    if (!killed) bad++;
  } finally {
    writeFileSync(m.file, src);
  }
}
process.exit(bad ? 1 : 0);
