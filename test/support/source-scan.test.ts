import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAULT_POINTS } from "./fault-points";
import {
  faultInjectionValues,
  findNeedsArguments,
  findPgOrSqsMocks,
  findUnconditionalSkips,
  listSources,
  missingFaultPoints,
} from "./source-scan";

test.each([
  ["mock.module('pg', () => ({}));"],
  ['mock.module("@aws-sdk/client-sqs", () => ({}));'],
  ["mock.module('../support/sql', () => ({}));"],
  ["mock.module('../support/sqs-harness', () => ({}));"],
  ["jest.mock('pg');"],
  ["vi.mock('@aws-sdk/client-sqs');"],
  ["spyOn(Client.prototype, 'query');"],
  ["spyOn(pool, 'connect').mockReturnValue(x);"],
  ["spyOn(sqs, 'send');"],
  ["spyOn(sqsClient, 'send');"],
  ["const spy = spyOn(SQSClient.prototype, 'send');"],
  ["spyOn(db.sql, 'query');"],
  ["spyOn(pg, 'Client');"],
  ["jest.spyOn(sqs, 'send');"],
  ["vi.spyOn(pool, 'query');"],
  ["jest.doMock('pg', () => ({}));"],
])("findPgOrSqsMocks flags: %s", (line) => {
  expect(findPgOrSqsMocks(`import x from 'y';\n${line}\n`)).toEqual([line]);
});

test("findPgOrSqsMocks leaves alone what is not a mock of pg or SQS, comments included", () => {
  const source = [
    "spyOn(console, 'log');",
    "const f = mock(() => 1);",
    "mock.module('./clock', () => ({}));",
    "// mock.module('pg', () => ({}));  how not to do it",
    "/* spyOn(sqs, 'send') */",
    "  * jest.mock('pg') in a block comment line",
    "const url = 'http://127.0.0.1:55432'; // not a mock",
    "run(); // spyOn(sqs, 'send') after the code",
    "/*",
    " mock.module('pg', () => ({}));",
    "*/",
    "const after = 1; /* spyOn(pool, 'x') */ const more = 2;",
    "spyOn(upgradeStep, 'run');", // 'pg' only as a whole word: upgrade has it inside
  ].join("\n");
  expect(findPgOrSqsMocks(source)).toEqual([]);
});

test("findPgOrSqsMocks keeps the real line number of what it finds after comments and blocks", () => {
  const source = [
    "/*",
    "a block",
    "*/",
    "// a comment",
    "spyOn(sqs, 'send');",
  ].join("\n");
  expect(findPgOrSqsMocks(source)).toEqual(["spyOn(sqs, 'send');"]);
  expect(
    findNeedsArguments(
      ["/* x */", "// c", "needs('submit')('a', f);"].join("\n"),
    ),
  ).toEqual([{ line: 3, args: ["submit"] }]);
});

test("findNeedsArguments reads the capabilities of every needs() call, quotes of both kinds, several on a line", () => {
  const source = [
    "needs('submit')('a', () => {});",
    'needs("submit", \'consumer\', "outbox")("b", () => {});',
    "const x = [needs('pool'), needs('metrics')];",
    "// needs('ignored') in a comment",
    "run(); // needs('bogus') after the code",
    "export function needs(...caps: Capability[]): typeof test {",
  ].join("\n");
  expect(findNeedsArguments(source)).toEqual([
    { line: 1, args: ["submit"] },
    { line: 2, args: ["submit", "consumer", "outbox"] },
    { line: 3, args: ["pool"] },
    { line: 3, args: ["metrics"] },
  ]);
});

test("findNeedsArguments follows parentheses inside the arguments, and an empty call has no arguments", () => {
  expect(findNeedsArguments("needs(...caps.map((c) => c))('x', fn);")).toEqual([
    { line: 1, args: ["...caps.map((c) => c)"], dynamic: true },
  ]);
  expect(findNeedsArguments("needs()('x', fn);")).toEqual([
    { line: 1, args: [] },
  ]);
  expect(findNeedsArguments("expect(x.needs('nope')).toBe(1);")).toEqual([]); // a method called needs is not ours
});

test("findNeedsArguments reports a call it cannot read, so it is not taken for valid", () => {
  expect(findNeedsArguments("needs(cap)('x', fn);")).toEqual([
    { line: 1, args: ["cap"], dynamic: true },
  ]);
  expect(findNeedsArguments("needs(...caps)('x', fn);")).toEqual([
    { line: 1, args: ["...caps"], dynamic: true },
  ]);
  expect(findNeedsArguments("needs('submit', cap)('x', fn);")).toEqual([
    { line: 1, args: ["submit", "cap"], dynamic: true },
  ]);
});

test.each([
  ["test.skip('x', () => {});"],
  ["it.skip('x', () => {});"],
  ["describe.skip('x', () => {});"],
  ["test.todo('x');"],
  ["test.only('x', () => {});"],
  ["xtest('x', () => {});"],
  ["xit('x', () => {});"],
  ["xdescribe('x', () => {});"],
  ["it.only('x', () => {});"],
  ["describe.only('x', () => {});"],
])("findUnconditionalSkips flags: %s", (line) =>
  expect(findUnconditionalSkips(`${line}\n`)).toEqual([line]),
);

test("findUnconditionalSkips leaves alone tests, comments and the names that only look like skips", () => {
  const source = [
    "test('x', () => {});",
    "// test.skip('x') in a comment",
    "const skipped = new Map();",
    "expect(needs('a')).toBe(test.skip);",
  ].join("\n");
  expect(findUnconditionalSkips(source)).toEqual([]); // a reference to test.skip is not a call
});

test("faultInjectionValues reads what a spec puts in FAULT_INJECTION, and ignores the empty value", () => {
  const source = [
    "env: { ...env, FAULT_INJECTION: 'crash_after_commit_before_ack' },",
    'FAULT_INJECTION: "fail_before_commit",',
    "FAULT_INJECTION: '',",
    "CAPS=x FAULT_INJECTION=crash_after_send_before_mark bun",
    "FAULT_INJECTION: `fail_before_commit`",
  ].join("\n");
  expect(faultInjectionValues(source)).toEqual([
    "crash_after_commit_before_ack",
    "fail_before_commit",
    "crash_after_send_before_mark",
    "fail_before_commit",
  ]);
});

test("missingFaultPoints says which declared fault points no source triggers", () => {
  const sources = [
    "FAULT_INJECTION: 'crash_after_commit_before_ack'",
    "x = { FAULT_INJECTION: 'crash_after_send_before_mark' }",
  ];
  expect(missingFaultPoints(FAULT_POINTS, sources)).toEqual([
    "fail_before_commit",
  ]);
  expect(
    missingFaultPoints(FAULT_POINTS, [
      ...sources,
      "FAULT_INJECTION: 'fail_before_commit'",
    ]),
  ).toEqual([]);
  expect(missingFaultPoints([], sources)).toEqual([]);
});

test("the declared fault points are the ones of the TEST-DESIGN contract", () => {
  expect([...FAULT_POINTS]).toEqual([
    "fail_before_commit",
    "crash_after_commit_before_ack",
    "crash_after_send_before_mark",
  ]);
});

test("listSources lists the .ts files of a folder and its subfolders, sorted, and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "wagering-scan-"));
  try {
    mkdirSync(join(root, "b"));
    const names = Array.from(
      { length: 12 },
      (_, i) => `f${String(11 - i).padStart(2, "0")}.ts`,
    ); // created backwards: readdir does not sort for us
    for (const name of names) writeFileSync(join(root, name), "");
    writeFileSync(join(root, "notes.md"), "");
    writeFileSync(join(root, "b", "c.ts"), "");
    expect(listSources(root)).toEqual([
      join(root, "b", "c.ts"),
      ...names.toSorted().map((n) => join(root, n)),
    ]);
    expect(listSources(join(root, "missing"))).toEqual([]); // a folder that does not exist yet (plans add them)
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
