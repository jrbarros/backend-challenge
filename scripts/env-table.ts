// The table of environment variables of the README, made from the configuration itself, so that a variable or a default that changes there
// cannot stay wrong here: test/meta/docs-truth.test.ts compares the README with what this prints.
// Usage: bun scripts/env-table.ts            prints the table
//        bun scripts/env-table.ts --write    puts it in README.md, between the two markers
import { readFileSync, writeFileSync } from "node:fs";
import { ENV_REFERENCE } from "../src/config/config";

const [START, END] = ["<!-- env:start -->", "<!-- env:end -->"];

export function envTable(): string {
  return [
    "| Variable | Default | What it is |",
    "|---|---|---|",
    ...ENV_REFERENCE.map(
      (v) => `| \`${v.name}\` | ${v.fallback} | ${v.meaning} |`,
    ),
  ].join("\n");
}

if (import.meta.main) {
  if (!process.argv.includes("--write")) console.log(envTable());
  else {
    const path = new URL("../README.md", import.meta.url).pathname;
    const readme = readFileSync(path, "utf8");
    const [from, to] = [readme.indexOf(START), readme.indexOf(END)];
    if (from < 0 || to < from)
      throw new Error(`README.md has no ${START} ... ${END} markers`);
    writeFileSync(
      path,
      `${readme.slice(0, from + START.length)}\n${envTable()}\n${readme.slice(to)}`,
    );
    console.log("README.md: the table of environment variables is up to date");
  }
}
