// The conventions that keep a skipped test honest: it names a capability that exists, nothing else is switched off, and every fault hook
// the app declares has a spec that hits it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CAPABILITIES, needs } from "../support/caps";
import { FAULT_POINTS } from "../support/fault-points";
import {
  faultInjectionValues,
  findNeedsArguments,
  findUnconditionalSkips,
  listSources,
  missingFaultPoints,
} from "../support/source-scan";

const ROOT = new URL("../..", import.meta.url).pathname;
// The scanner's own tests and these tests hold examples of what they look for, in strings.
const EXAMPLES = [
  "test/support/source-scan.test.ts",
  "test/meta/capabilities.test.ts",
  "test/meta/no-mocks.test.ts",
];
const sources = () =>
  listSources(`${ROOT}test`)
    .map((f) => f.slice(ROOT.length))
    .filter((f) => !EXAMPLES.includes(f))
    .map((file) => ({ file, text: readFileSync(`${ROOT}${file}`, "utf8") }));

test("every needs() call names a known capability, as a string literal", () => {
  const offenders = sources().flatMap(({ file, text }) =>
    findNeedsArguments(text).flatMap((call) =>
      call.dynamic
        ? [
            `${file}:${call.line} needs(${call.args.join(", ")}): every argument must be a string literal`,
          ]
        : call.args
            .filter(
              (a) => !CAPABILITIES.includes(a as (typeof CAPABILITIES)[number]),
            )
            .map((a) => `${file}:${call.line} needs('${a}'): not a capability`),
    ),
  );
  expect(offenders).toEqual([]);
});

test("the scan of needs() looks at something: the specs use most of the capabilities", () => {
  const used = new Set(
    sources().flatMap(({ text }) =>
      findNeedsArguments(text).flatMap((call) => call.args),
    ),
  );
  for (const capability of [
    "submit",
    "consumer",
    "outbox",
    "worker",
    "metrics",
    "fault-hooks",
    "health",
    "pool",
  ])
    expect(used.has(capability)).toBe(true);
});

test("with CAPS=all no test is skipped", () => {
  // nothing is switched off for good, whatever CAPS says
  const hidden = sources().flatMap(({ file, text }) =>
    findUnconditionalSkips(text).map((line) => `${file}: ${line}`),
  );
  expect(hidden).toEqual([]);
  // and with CAPS=all needs() lets every capability through: the only skips left are the ones a missing capability asks for
  const saved = process.env.CAPS;
  process.env.CAPS = "all";
  try {
    for (const capability of CAPABILITIES)
      expect(needs(capability)).not.toBe(test.skip);
  } finally {
    if (saved === undefined) delete process.env.CAPS;
    else process.env.CAPS = saved;
  }
});

test("every fault injection a spec asks for is a declared fault point", () => {
  const asked = new Set(
    sources().flatMap(({ text }) => faultInjectionValues(text)),
  );
  expect(asked.size).toBeGreaterThan(0); // C-5 and C-6 ask for theirs
  expect(
    [...asked].filter(
      (value) => !(FAULT_POINTS as readonly string[]).includes(value),
    ),
  ).toEqual([]);
});

// Plans 5 and 6 add the specs of the hooks they declare (fail_before_commit among them): until the app has fault hooks there is nothing to hold it to.
needs("fault-hooks")(
  "every declared fault point has a spec that triggers it",
  () => {
    expect(
      missingFaultPoints(
        FAULT_POINTS,
        sources().map(({ text }) => text),
      ),
    ).toEqual([]);
  },
);
