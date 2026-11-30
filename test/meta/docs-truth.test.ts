// The documents say only what exists. A path a document names is a file of the repository; a test it quotes is a test with that title, in that
// file; an ADR of the index is a file with a status; a script of package.json is in the README; the table of environment variables is the one
// the configuration generates; and the limitations name what was left out. A document that drifts from the code fails here, not in a review.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { envTable } from "../../scripts/env-table";

const ROOT = new URL("../..", import.meta.url).pathname;
const read = (path: string) => readFileSync(`${ROOT}${path}`, "utf8");
const DOCUMENTS = [
  "README.md",
  "docs/ARCHITECTURE.md",
  "docs/TEST-MATRIX.md",
  "docs/adr/README.md",
];

// What a document names in backticks and is a path of the repository: under one of its folders, or one of the files at its root.
const PATH =
  /`((?:src|test|docs|scripts|docker)\/[^`\s]*|Dockerfile|docker-compose(?:\.test)?\.yml|\.env\.example|\.env\.test|package\.json|bunfig\.toml|tsconfig\.json)`/g;
export const pathsIn = (markdown: string): string[] => [
  ...new Set([...markdown.matchAll(PATH)].map((m) => m[1]!)),
];
export const missingPaths = (markdown: string, root: string): string[] =>
  pathsIn(markdown).filter((path) => !existsSync(`${root}${path}`));

// A row that quotes a test: a path in backticks in one cell and, in the next, the beginning of the test's title between double quotes.
const QUOTED = /`((?:src|test)\/[^`\s]+)`\s*\|\s*"([^"]+)"/g;
export const quotedTests = (
  markdown: string,
): { file: string; title: string }[] =>
  [...markdown.matchAll(QUOTED)].map((m) => ({ file: m[1]!, title: m[2]! }));
export function missingTests(markdown: string, root: string): string[] {
  return quotedTests(markdown)
    .filter(
      ({ file, title }) =>
        !existsSync(`${root}${file}`) ||
        !readFileSync(`${root}${file}`, "utf8").includes(title),
    )
    .map(({ file, title }) => `${file}: "${title}"`);
}

for (const document of DOCUMENTS) {
  test(`${document}: every path it names exists`, () => {
    expect(pathsIn(read(document)).length).toBeGreaterThan(1); // it names something: the scan is not reading an empty page
    expect(missingPaths(read(document), ROOT)).toEqual([]);
  });
}

test("the decision table of the architecture names code and a test for every decision", () => {
  const architecture = read("docs/ARCHITECTURE.md");
  const table = architecture.slice(
    architecture.indexOf("## Decisions"),
    architecture.indexOf("## ", architecture.indexOf("## Decisions") + 3),
  );
  const rows = table
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("| ") &&
        !line.startsWith("| Decision") &&
        !/^\|[\s:|-]+$/.test(line), // the row under the heading, however a formatter pads it
    );
  expect(rows.length).toBeGreaterThanOrEqual(20);
  for (const row of rows) {
    const [, , code, verify] = row.split("|");
    expect({
      row: row.slice(0, 60),
      code: pathsIn(code ?? "").length > 0,
    }).toEqual({ row: row.slice(0, 60), code: true });
    expect({
      row: row.slice(0, 60),
      test: /`(?:src|test|scripts)\//.test(verify ?? ""),
    }).toEqual({ row: row.slice(0, 60), test: true });
  }
});

test("every test the matrix quotes exists with that title, in that file", () => {
  const matrix = read("docs/TEST-MATRIX.md");
  expect(quotedTests(matrix).length).toBeGreaterThanOrEqual(40);
  expect(missingTests(matrix, ROOT)).toEqual([]);
});

test("the index of the ADRs and the folder say the same, and every ADR has a status", () => {
  const files = readdirSync(`${ROOT}docs/adr`)
    .filter((f) => /^\d{4}-.*\.md$/.test(f))
    .sort();
  const listed = [
    ...read("docs/adr/README.md").matchAll(/\]\((\d{4}-[^)]+\.md)\)/g),
  ]
    .map((m) => m[1]!)
    .sort();
  expect(files.length).toBeGreaterThanOrEqual(10);
  expect(listed).toEqual(files);
  for (const file of files)
    expect({
      file,
      status: /^\*\*Status:\*\* \w+/m.test(read(`docs/adr/${file}`)),
    }).toEqual({ file, status: true });
});

test("the README names every script of package.json", () => {
  const readme = read("README.md");
  const scripts = Object.keys(
    (JSON.parse(read("package.json")) as { scripts: Record<string, string> })
      .scripts,
  );
  expect(scripts.filter((name) => !readme.includes(`bun run ${name}`))).toEqual(
    [],
  );
});

test("the table of environment variables in the README is the one the configuration generates", () => {
  const readme = read("README.md");
  const [start, end] = ["<!-- env:start -->", "<!-- env:end -->"];
  expect(readme).toContain(start);
  expect(
    readme
      .slice(readme.indexOf(start) + start.length, readme.indexOf(end))
      .trim(),
  ).toBe(envTable().trim()); // `bun scripts/env-table.ts --write` brings it up to date
});

test("the architecture lists the twelve interpretations and says what was left out", () => {
  const architecture = read("docs/ARCHITECTURE.md");
  const section = (title: string) => {
    const from = architecture.indexOf(`## ${title}`);
    expect({ title, found: from >= 0 }).toEqual({ title, found: true });
    const next = architecture.indexOf("\n## ", from + 3);
    return architecture.slice(from, next < 0 ? undefined : next);
  };
  expect(
    section("Interpretations")
      .split("\n")
      .filter((line) => /^\d+\. /.test(line)),
  ).toHaveLength(12);
  const limitations = section("Limitations");
  for (const word of [
    "mutation",
    "Authentication",
    "E1",
    "E3",
    "E4",
    "E7",
    "partial reversal",
    "double-entry",
    "OpenTelemetry",
  ])
    expect({ word, named: limitations.includes(word) }).toEqual({
      word,
      named: true,
    });
});

test("negative control: a path that is not there and a test that is not there are both seen, and what exists is let through", () => {
  const unwritten = ["a test", "nobody", "wrote"].join(" "); // put together here: spelled out, this very file would hold the title
  const page = [
    "The lock is taken in `src/modules/wagering/application/process-wager-transaction.ts` and in `src/modules/wagering/application/nowhere.ts`.",
    '| a rule | `test/meta/docs-truth.test.ts` | "negative control: a path that is not there" |',
    `| a rule | \`test/meta/docs-truth.test.ts\` | "${unwritten}" |`,
    '| a rule | `test/meta/not-a-file.test.ts` | "anything" |',
    "Run `bun run test` and read `docs/DESIGN.md`; `src` alone and `POST /wallets` are not paths.",
  ].join("\n");
  expect(missingPaths(page, ROOT)).toEqual([
    "src/modules/wagering/application/nowhere.ts",
    "test/meta/not-a-file.test.ts",
  ]);
  expect(missingTests(page, ROOT)).toEqual([
    `test/meta/docs-truth.test.ts: "${unwritten}"`,
    'test/meta/not-a-file.test.ts: "anything"',
  ]);
});
