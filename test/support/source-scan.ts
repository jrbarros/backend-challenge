// Scans of the test sources for the meta tests. They read text, not syntax: comments are dropped first and what is left is matched,
// which is enough to keep the conventions of the suite (no mocks of the infrastructure, known capabilities, no hidden skips).
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Keeps the line numbers: a comment becomes an empty line, not a missing one.
function codeLines(source: string): { line: number; text: string }[] {
  let inBlock = false;
  return source.split("\n").map((raw, i) => {
    let text = raw;
    if (inBlock) {
      const end = text.indexOf("*/");
      if (end < 0) return { line: i + 1, text: "" };
      text = text.slice(end + 2);
      inBlock = false;
    }
    text = text.replace(/\/\*.*?\*\//g, "");
    const open = text.indexOf("/*");
    if (open >= 0) {
      text = text.slice(0, open);
      inBlock = true;
    }
    text = text
      .replace(/^\s*\/\/.*$/, "")
      .replace(/\s\/\/.*$/, "")
      .replace(/^\s*\*(?!\/).*$/, "");
    return { line: i + 1, text };
  });
}

export function listSources(dir: string): string[] {
  try {
    return (readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f))
      .sort();
  } catch {
    return []; // a folder that no plan has created yet
  }
}

const MODULE_MOCK =
  /\b(?:mock\.module|(?:jest|vi)\.(?:mock|doMock))\(\s*(['"`])(?:pg|@aws-sdk\/client-sqs|[^'"`]*\/(?:sql|sqs-harness))\1/;
const SPY_ON = /\bspyOn\(\s*([^,)]+)/; // also the one of jest.spyOn and vi.spyOn: the word boundary sits after the dot
const INFRASTRUCTURE = /\bpg\b|client|pool|sqs|sql/i;

// The lines that mock or spy on pg, the SQS client, or the support modules that wrap them.
export function findPgOrSqsMocks(source: string): string[] {
  const raw = source.split("\n");
  return codeLines(source)
    .filter(
      ({ text }) =>
        MODULE_MOCK.test(text) ||
        INFRASTRUCTURE.test(SPY_ON.exec(text)?.[1] ?? ""),
    )
    .map(({ line }) => raw[line - 1]!.trim());
}

// Every needs(...) call and its arguments; `dynamic` when an argument is not a string literal, so it cannot be checked.
export function findNeedsArguments(
  source: string,
): { line: number; args: string[]; dynamic?: true }[] {
  const found: { line: number; args: string[]; dynamic?: true }[] = [];
  for (const { line, text } of codeLines(source)) {
    if (/\bfunction needs\b/.test(text)) continue;
    for (let at = text.search(/(?<![\w.])needs\(/); at >= 0;) {
      const open = text.indexOf("(", at);
      let depth = 0;
      let close = open;
      for (; close < text.length; close++) {
        if (text[close] === "(") depth++;
        if (text[close] === ")" && --depth === 0) break;
      }
      const raw = text.slice(open + 1, close).trim();
      const parts = raw === "" ? [] : raw.split(",").map((a) => a.trim());
      const literals = parts.map((a) => /^(['"])([^'"]+)\1$/.exec(a)?.[2]);
      const dynamic = literals.some((l) => l === undefined);
      found.push({
        line,
        args: parts.map((a, i) => literals[i] ?? a),
        ...(dynamic ? { dynamic: true as const } : {}),
      });
      const next = text.slice(close).search(/(?<![\w.])needs\(/);
      at = next < 0 ? -1 : close + next;
    }
  }
  return found;
}

// Calls that switch a test off for good (or run only it): what CAPS=all must not leave behind.
export function findUnconditionalSkips(source: string): string[] {
  const raw = source.split("\n");
  return codeLines(source)
    .filter(({ text }) =>
      /\b(?:test|it|describe)\.(?:skip|todo|only)\s*\(|\b(?:xtest|xit|xdescribe)\s*\(/.test(
        text,
      ),
    )
    .map(({ line }) => raw[line - 1]!.trim());
}

// A guard that returns nothing: `if (...) return;` on one line, with or without braces, or with the return on the next line. It is how a test
// passes without having looked at anything. A return with a value and a plain `return;` at the end of a helper are something else.
export function findEarlyReturns(source: string): string[] {
  const raw = source.split("\n");
  const lines = codeLines(source);
  const bareReturn = /^\s*return\s*;?\s*\}?\s*$/;
  return lines
    .filter(
      ({ text }, i) =>
        /\bif\s*\(.*\)\s*\{?\s*return\s*;?\s*\}?\s*$/.test(text) ||
        (/\bif\s*\(.*\)\s*\{?\s*$/.test(text) &&
          bareReturn.test(lines[i + 1]?.text ?? "")),
    )
    .map(({ line }) => raw[line - 1]!.trim());
}

// What a source puts in FAULT_INJECTION (the empty value is "no fault" and is left out).
export function faultInjectionValues(source: string): string[] {
  const values: string[] = [];
  for (const { text } of codeLines(source)) {
    for (const m of text.matchAll(
      /FAULT_INJECTION\s*[:=]\s*(?:(['"`])([^'"`]*)\1|([A-Za-z0-9_]+))/g,
    )) {
      const value = m[2] ?? m[3] ?? "";
      if (value !== "") values.push(value);
    }
  }
  return values;
}

export function missingFaultPoints(
  declared: readonly string[],
  sources: string[],
): string[] {
  const used = new Set(sources.flatMap(faultInjectionValues));
  return declared.filter((point) => !used.has(point));
}
