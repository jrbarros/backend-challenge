// A-1, the half about the domain: nothing under a `domain` folder of src imports a framework, the ORM, the driver or the SDK, or reaches out of
// the domain, and nothing in it is a decorator. The build is what keeps the domain pure; this is the check it runs.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkDomainPurity,
  domainFiles,
} from "../../scripts/check-domain-purity";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wagering-purity-"));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("the domain of the repository is pure", () => {
  expect(checkDomainPurity(ROOT)).toEqual([]);
});

test("the scan looks at the domain: the files of plan 3 are in it, and tests are not", () => {
  const files = domainFiles(ROOT).map((f) => f.slice(ROOT.length + 1));
  expect(files.length).toBeGreaterThanOrEqual(12);
  for (const expected of [
    "src/shared/domain/money.ts",
    "src/modules/wallet/domain/wallet.ts",
    "src/modules/wagering/domain/settle-wager.ts",
    "src/modules/messaging/domain/events.ts",
  ])
    expect(files).toContain(expected);
  expect(files.filter((f) => f.endsWith(".test.ts"))).toEqual([]);
});

test("it finds an import of a framework, of the driver, of the infrastructure, a decorator, and lets the clean file and the allowed imports pass", () => {
  const root = tree({
    "src/modules/a/domain/framework.ts":
      "import { Injectable } from '@nestjs/common';\nexport const x = 1;\n",
    "src/modules/a/domain/driver.ts":
      "import { Client } from 'pg';\nexport const y = 2;\n",
    "src/modules/a/domain/decorated.ts":
      "// @Injectable() in a comment is fine\n@Entity()\nexport class Z {}\n",
    "src/modules/a/domain/reaches-out.ts":
      "import { repo } from '../infrastructure/repo';\nexport const w = repo;\n",
    "src/modules/a/domain/clean.ts":
      "import { createHash } from 'node:crypto';\nimport canonicalize from 'canonicalize';\nimport { other } from './other';\nimport { shared } from '../../b/domain/shared';\nexport const ok = [createHash, canonicalize, other, shared];\n",
    "src/modules/a/domain/other.ts": "export const other = 1;\n",
    "src/modules/b/domain/shared.ts": "export const shared = 2;\n",
    "src/modules/a/infrastructure/repo.ts":
      "import { Client } from 'pg';\nexport const repo = Client;\n", // outside the domain: not scanned
    "src/modules/a/domain/framework.test.ts":
      "import { Injectable } from '@nestjs/common';\n", // tests are not scanned
  });
  const findings = checkDomainPurity(root);
  expect(findings.map((f) => f.split(" ")[0])).toEqual([
    "src/modules/a/domain/decorated.ts:2",
    "src/modules/a/domain/driver.ts:1",
    "src/modules/a/domain/framework.ts:1",
    "src/modules/a/domain/reaches-out.ts:1",
  ]);
  expect(findings.find((f) => f.includes("framework.ts"))).toContain(
    "@nestjs/common",
  );
  expect(findings.find((f) => f.includes("reaches-out.ts"))).toContain(
    "../infrastructure/repo",
  );
});
