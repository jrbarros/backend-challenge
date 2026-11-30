// A-1, the rest: conventions of the sources of the service that a build would not catch. Each scan is a function over a tree, run on the
// repository and, as a negative control, on a tree made for the purpose that breaks the rule (a scan that cannot fail proves nothing).
//   1. no plain FOR UPDATE: FOR NO KEY UPDATE is the lock of the wallet and FOR UPDATE SKIP LOCKED the claim of the outbox; a plain FOR UPDATE
//      conflicts with the FOR KEY SHARE that every insert referencing the wallet takes, which is the deadlock of ADR 0004.
//   2. the `pg` driver is imported only by src/database (and src/modules/observability, the home of the readiness probe): everything else goes
//      through Database, which is where the timeouts, the error classification and the pool live.
//   3. no float on the way of money: a file of money does not parse or convert through number.
// shortcut: comments are removed with regular expressions, not a parser, so a `//` inside a string hides the rest of its line from the scans;
// upgrade to the TypeScript scanner if a scan ever needs the text after one.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wagering-scan-"));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const files = (root: string, ext: RegExp): string[] => {
  try {
    return (readdirSync(join(root, "src"), { recursive: true }) as string[])
      .filter((f) => ext.test(f))
      .map((f) => join("src", f))
      .sort();
  } catch {
    return [];
  }
};
const stripTs = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:'"`])\/\/.*$/gm, "$1");
const stripSql = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--.*$/gm, "");
const read = (root: string, file: string) =>
  (file.endsWith(".sql") ? stripSql : stripTs)(
    readFileSync(join(root, file), "utf8"),
  );
const isTest = (file: string) => /\.test\.ts$/.test(file);

// FOR UPDATE is allowed with SKIP LOCKED, with or without the OF clause that says which table of the query it locks
export const plainForUpdate = (root: string): string[] =>
  files(root, /\.(ts|sql)$/).filter((f) =>
    /\bfor\s+update\b(?!\s+(?:of\s+[\w.,\s]+?\s+)?skip\s+locked\b)/i.test(
      read(root, f),
    ),
  );
export const pgImports = (root: string): string[] =>
  files(root, /\.ts$/)
    .filter(
      (f) =>
        !isTest(f) &&
        !f.startsWith(join("src", "database") + "/") &&
        !f.startsWith(join("src", "modules", "observability") + "/"),
    )
    .filter((f) =>
      /\bfrom\s+['"]pg['"]|\brequire\(\s*['"]pg['"]\s*\)|\bimport\(\s*['"]pg['"]\s*\)/.test(
        read(root, f),
      ),
    );
export const floatInMoney = (root: string): string[] =>
  files(root, /\.ts$/).filter(
    (f) =>
      !isTest(f) &&
      /money/i.test(f) &&
      /\bparseFloat\b|\bNumber\(/.test(read(root, f)),
  );

test("no plain FOR UPDATE in the sources or the migrations", () => {
  expect(files(ROOT, /\.sql$/).length).toBeGreaterThanOrEqual(10); // the migrations are in the scan: five pairs
  expect(plainForUpdate(ROOT)).toEqual([]);
});
test("negative control: the scan sees a plain FOR UPDATE in a string, a template and a migration, and lets the allowed forms and the comments through", () => {
  const root = tree({
    "src/a.ts": "const q = 'select id from wallets for update';",
    "src/b.ts": "const q = `select id\n  from wallets\n  FOR   UPDATE`;",
    "src/c.sql": "select 1 from wallets\n for update;",
    "src/ok-1.ts":
      "const q = 'select id from outbox_messages for update skip locked';",
    "src/ok-2.ts": "const q = 'select id from wallets for no key update';",
    "src/ok-5.ts":
      "const q = 'select o.id from outbox_messages o for update of o skip locked';",
    "src/d.ts":
      "const q = 'select o.id from outbox_messages o for update of o';",
    "src/ok-3.ts": "// a FOR UPDATE that follows deadlocks\nconst x = 1;",
    "src/ok-4.sql": "-- for update is not for the wallet\nselect 1;",
  });
  expect(plainForUpdate(root)).toEqual([
    "src/a.ts",
    "src/b.ts",
    "src/c.sql",
    "src/d.ts",
  ]);
});

test("nothing imports the pg driver but the database and the readiness probe", () => {
  expect(pgImports(ROOT)).toEqual([]);
});
test("negative control: an import of pg outside src/database and src/modules/observability is seen, a test and the allowed folders are not", () => {
  const root = tree({
    "src/modules/wallet/x.ts": "import { Pool } from 'pg';",
    "src/modules/wallet/y.ts": "const { Client } = require('pg');",
    "src/modules/wallet/z.ts": "const pg = await import('pg');",
    "src/modules/wallet/x.test.ts": "import { Client } from 'pg';",
    "src/database/ok.ts": "import { Client } from 'pg';",
    "src/modules/observability/ok.ts": "import { Client } from 'pg';",
    "src/modules/wallet/ok-comment.ts":
      "// import { Pool } from 'pg';\nexport const a = 1;",
  });
  expect(pgImports(root)).toEqual([
    "src/modules/wallet/x.ts",
    "src/modules/wallet/y.ts",
    "src/modules/wallet/z.ts",
  ]);
});

test("no file of money goes through a float", () => {
  const money = files(ROOT, /\.ts$/).filter(
    (f) => !isTest(f) && /money/i.test(f),
  );
  expect(money.length).toBeGreaterThanOrEqual(1); // the scan has something to look at
  expect(floatInMoney(ROOT)).toEqual([]);
});
test("negative control: parseFloat and Number( in a file of money are seen, in another file and in a test they are not", () => {
  const root = tree({
    "src/shared/domain/money.ts":
      "export const f = (s: string) => parseFloat(s);",
    "src/modules/wallet/money-view.ts":
      "export const n = (s: string) => Number(s);",
    "src/shared/domain/money.test.ts": "Number(1);",
    "src/modules/wallet/other.ts": "export const n = (s: string) => Number(s);",
    "src/shared/domain/money-ok.ts":
      "// no parseFloat here\nexport const ok = 1n;",
  });
  expect(floatInMoney(root)).toEqual([
    "src/modules/wallet/money-view.ts",
    "src/shared/domain/money.ts",
  ]);
});
