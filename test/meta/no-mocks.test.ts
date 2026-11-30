// The suite proves things against the real Postgres and the real SQS emulator; a mock of either would make a green test mean nothing.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { findPgOrSqsMocks, listSources } from "../support/source-scan";

const ROOT = new URL("../..", import.meta.url).pathname;
const SCANNED = ["test/integration", "test/concurrency", "test/chaos"];
// The one place where a fake SQS client is the point: the batch adapter is checked against the answers of SendMessageBatch (plan 6).
const ALLOWLIST = ["test/integration/outbox-batch-adapter.test.ts"];
const files = () =>
  SCANNED.flatMap((dir) => listSources(`${ROOT}${dir}`)).map((f) =>
    f.slice(ROOT.length),
  );

test("integration, concurrency and chaos tests never mock pg or the SQS client", () => {
  const offenders = files()
    .filter((f) => !ALLOWLIST.includes(f))
    .flatMap((f) =>
      findPgOrSqsMocks(readFileSync(`${ROOT}${f}`, "utf8")).map(
        (line) => `${f}: ${line}`,
      ),
    );
  expect(offenders).toEqual([]);
});

test("the scan looks at something: every folder it names has sources", () => {
  for (const dir of SCANNED)
    expect(listSources(`${ROOT}${dir}`).length).toBeGreaterThan(0);
});

test("the allowlist names only files inside the scanned folders", () => {
  for (const file of ALLOWLIST)
    expect(SCANNED.some((dir) => file.startsWith(`${dir}/`))).toBe(true);
});
