import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MetricSeries, parsePrometheus } from "./lib/scrape";
import { PhaseRecorder } from "./lib/recorder";
import { loadConfig } from "../../src/config/config";
import { FAST_TIMINGS } from "../concurrency/_setup";
import {
  isValidRun,
  paramsOf,
  parseArgs,
  phaseReport,
  profilePlan,
  serverNumbers,
  SHIPPED_TIMINGS,
  sustainableSaturation,
} from "./run-load";

test("parseArgs: with nothing it is the full profile, written to docs/LOAD-TEST.md and load-results", () => {
  expect(parseArgs([])).toEqual({
    profile: "full",
    outPath: "docs/LOAD-TEST.md",
    resultsDir: "load-results",
    stub: false,
    stubCorrupt: false,
  });
});

test("parseArgs reads every flag, and ignores the -- that bun run passes through", () => {
  expect(
    parseArgs([
      "--",
      "--profile",
      "smoke",
      "--stub",
      "--stub-corrupt",
      "--out",
      "a.md",
      "--results-dir",
      "r",
    ]),
  ).toEqual({
    profile: "smoke",
    outPath: "a.md",
    resultsDir: "r",
    stub: true,
    stubCorrupt: true,
  });
  expect(
    parseArgs([
      "--urls",
      "http://a:1/,http://b:2",
      "--database-url",
      "postgres://x",
    ]),
  ).toEqual({
    profile: "full",
    outPath: "docs/LOAD-TEST.md",
    resultsDir: "load-results",
    stub: false,
    stubCorrupt: false,
    baseUrls: ["http://a:1", "http://b:2"],
    databaseUrl: "postgres://x",
  });
});

test.each([
  [["--profile", "huge"], /profile must be smoke or full/],
  [["--profile"], /--profile needs a value/],
  [["--out"], /--out needs a value/],
  [["--out", "--stub"], /--out needs a value/], // the next word is a flag, not the value
  [["--results-dir"], /--results-dir needs a value/],
  [["--urls"], /--urls needs a value/],
  [["--nope"], /unknown flag --nope/],
  [["--stub-corrupt"], /--stub-corrupt needs --stub/],
  [
    ["--stub", "--urls", "http://a", "--database-url", "u"],
    /either --stub or --urls/,
  ],
  [["--urls", "http://a"], /--urls and --database-url go together/],
  [["--database-url", "u"], /--urls and --database-url go together/],
  [["--urls", "not a url", "--database-url", "u"], /"not a url" is not a URL/],
])("parseArgs refuses %j", (args, message) => {
  expect(() => parseArgs(args)).toThrow(message);
});

test("the smoke plan is L-1 to L-4 in 5-second phases, with a fixed rate where the load is open", () => {
  const plan = profilePlan("smoke");
  expect(plan.map((p) => p.name.slice(0, 3))).toEqual([
    "L-1",
    "L-1",
    "L-2",
    "L-3",
    "L-4",
  ]);
  expect(plan.map((p) => p.scenario().name)).toEqual([
    "many-wallets",
    "many-wallets",
    "hot-wallet",
    "duplicate-burst-50",
    "mixed",
  ]);
  for (const p of plan)
    expect(p.timing).toEqual({
      warmupMs: 1_000,
      steadyMs: 3_000,
      cooldownMs: 1_000,
    });
  expect(plan.map((p) => p.load(Number.NaN))).toEqual([
    { mode: "closed", concurrency: 8 },
    { mode: "open", ratePerSec: 100 },
    { mode: "closed", concurrency: 8 },
    { mode: "closed", concurrency: 8 },
    { mode: "closed", concurrency: 8 },
  ]);
  expect(plan.map((p) => p.measuresSaturation ?? false)).toEqual([
    false,
    false,
    false,
    false,
    false,
  ]);
});

test("the full plan is the phases of TEST-DESIGN section 9, and the open ones are a share of the saturation measured by the closed ones", () => {
  const plan = profilePlan("full");
  expect(plan.map((p) => p.scenario().name)).toEqual([
    "many-wallets",
    "many-wallets",
    "many-wallets",
    "many-wallets",
    "many-wallets",
    "hot-wallet",
    "hot-wallet-90",
    "duplicate-burst-50",
    "duplicate-burst-200",
    "duplicate-burst-200-hot-key",
    "mixed",
  ]);
  for (const p of plan)
    expect(p.timing).toEqual({
      warmupMs: 10_000,
      steadyMs: 60_000,
      cooldownMs: 5_000,
    });
  expect(plan.slice(0, 5).map((p) => p.load(1_000))).toEqual([
    { mode: "closed", concurrency: 8 },
    { mode: "closed", concurrency: 32 },
    { mode: "closed", concurrency: 128 },
    { mode: "open", ratePerSec: 600 },
    { mode: "open", ratePerSec: 800 },
  ]);
  expect(
    plan
      .slice(5)
      .every(
        (p) => (p.load(1_000) as { concurrency: number }).concurrency === 24,
      ),
  ).toBe(true);
  expect(plan.map((p) => p.measuresSaturation ?? false)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
  expect(plan[3]!.load(Number.NaN)).toEqual({ mode: "open", ratePerSec: 1 }); // nothing was measured: a rate that still runs
  expect(plan[3]!.load(1)).toEqual({ mode: "open", ratePerSec: 1 }); // and one that rounds to nothing is still 1
  expect(plan[4]!.load(1_234)).toEqual({ mode: "open", ratePerSec: 987 }); // 80% of 1234, rounded down
});

test("every phase builds a new scenario each time it is asked", () => {
  for (const profile of ["smoke", "full"] as const)
    for (const spec of profilePlan(profile))
      expect(spec.scenario()).not.toBe(spec.scenario());
});

test("a run is valid when the reconciliation is and no phase had an error", () => {
  expect(isValidRun({ ok: true }, [{ errorRate: 0 }, { errorRate: 0 }])).toBe(
    true,
  );
  expect(isValidRun({ ok: true }, [])).toBe(true);
  expect(isValidRun({ ok: false }, [{ errorRate: 0 }])).toBe(false);
  expect(
    isValidRun({ ok: true }, [{ errorRate: 0 }, { errorRate: 0.0001 }]),
  ).toBe(false);
  // a run that was stopped in the middle (the machine slept) measured nothing, whatever its phases say; a late timer is not that
  expect(isValidRun({ ok: true }, [{ errorRate: 0 }], 9_999)).toBe(true);
  expect(isValidRun({ ok: true }, [{ errorRate: 0 }], 10_000)).toBe(false);
});

// A closed loop can go faster than the system keeps up with, for a while: the events are left for later and the outbox falls behind. A rate
// taken from such a phase is one the system does not sustain, and an open loop at 80% of it queues without end (found by the bench in
// containers: 1 221 requests a second with the outbox 20 s behind, and an open phase at 977 that ended in timeouts).
test("the saturation is the best throughput of the closed phases in which the outbox kept up, and the best of all when none did", () => {
  expect(sustainableSaturation([])).toBeNaN(); // nothing measured yet: the open phases have no rate to take a share of
  expect(
    sustainableSaturation([{ throughputOk: 800, maxOutboxLagS: 0.7 }]),
  ).toBe(800);
  expect(
    sustainableSaturation([
      { throughputOk: 1_161, maxOutboxLagS: 0.7 },
      { throughputOk: 1_221, maxOutboxLagS: 20.6 },
      { throughputOk: 944, maxOutboxLagS: 50.5 },
    ]),
  ).toBe(1_161);
  expect(
    sustainableSaturation([
      { throughputOk: 700, maxOutboxLagS: 1 },
      { throughputOk: 900, maxOutboxLagS: 5 },
      { throughputOk: 1_000, maxOutboxLagS: 5.1 },
    ]),
  ).toBe(900); // five seconds is still keeping up
  expect(
    sustainableSaturation([
      { throughputOk: 1_221, maxOutboxLagS: 20.6 },
      { throughputOk: 944, maxOutboxLagS: 50.5 },
    ]),
  ).toBe(1_221); // none kept up: the best there is
  expect(
    sustainableSaturation([
      { throughputOk: 500, maxOutboxLagS: Number.NaN },
      { throughputOk: 400, maxOutboxLagS: 30 },
    ]),
  ).toBe(500); // a system that does not say its lag is taken at its word
});

test("the server numbers of a phase are how much the lock timeouts grew and the worst lag it saw, and NaN when the system did not say", () => {
  const series = (...texts: string[]) =>
    new MetricSeries(
      texts.map((text) => ({ url: "a", samples: parsePrometheus(text) })),
    );
  const before = series("wallet_lock_timeouts_total 3\noutbox_lag_seconds 1");
  const after = series(
    "wallet_lock_timeouts_total 3\noutbox_lag_seconds 1",
    "wallet_lock_timeouts_total 10\noutbox_lag_seconds 6",
    "wallet_lock_timeouts_total 10\noutbox_lag_seconds 2",
  );
  expect(serverNumbers(before, after)).toEqual({
    lockConflicts: 7,
    maxOutboxLagS: 6,
  });
  expect(serverNumbers(series("x 1"), series("x 1"))).toEqual({
    lockConflicts: Number.NaN,
    maxOutboxLagS: Number.NaN,
  });
});

test("a phase report keeps the numbers of the phase and adds its name in the plan, the load in words and the real warm-up and cool-down", () => {
  const result = {
    name: "many-wallets",
    mode: "closed" as const,
    durationMs: 60_000,
    ...new PhaseRecorder().summary(60_000),
  };
  expect(
    phaseReport(
      result,
      "L-1 muitas wallets, fechado 8",
      { mode: "closed", concurrency: 8 },
      { warmupMs: 10_000, steadyMs: 60_000, cooldownMs: 5_000 },
      { lockConflicts: 1, maxOutboxLagS: 2 },
    ),
  ).toEqual({
    ...result,
    name: "L-1 muitas wallets, fechado 8",
    params: "8 usuários",
    warmupMs: 10_000,
    cooldownMs: 5_000,
    server: { lockConflicts: 1, maxOutboxLagS: 2 },
  });
  expect(
    phaseReport(
      result,
      "x",
      { mode: "open", ratePerSec: 300 },
      { warmupMs: 1, steadyMs: 2, cooldownMs: 3 },
      { lockConflicts: 0, maxOutboxLagS: 0 },
    ),
  ).toMatchObject({
    params: "300 req/s",
    warmupMs: 1,
    cooldownMs: 3,
    durationMs: 60_000,
  });
});

test("parseArgs reads the entry of the app, for a system that is not at the usual place", () => {
  expect(parseArgs(["--entry", "src/other.ts"]).entry).toBe("src/other.ts");
  expect(() => parseArgs(["--entry"])).toThrow(/needs a value/);
});

test("paramsOf says the load in words", () => {
  expect(paramsOf({ mode: "closed", concurrency: 8 })).toBe("8 usuários");
  expect(paramsOf({ mode: "open", ratePerSec: 100 })).toBe("100 req/s");
});

test("the full profile on its own system fails with exit 2 and says the app is missing, before anything is created", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-load-"));
  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      "test/load/run-load.ts",
      "--profile",
      "full",
      "--entry",
      "src/nope.ts",
      "--out",
      join(dir, "LOAD-TEST.md"),
      "--results-dir",
      join(dir, "results"),
    ],
    {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code).toBe(2);
  expect(err).toMatch(/run-load: .*src\/nope\.ts/);
  expect(out).toBe("");
  expect(() => readFileSync(join(dir, "LOAD-TEST.md"))).toThrow(); // no report of a run that did not happen
});

test("a wrong flag fails with exit 2 and the usage", async () => {
  const proc = Bun.spawn(
    [process.execPath, "run", "test/load/run-load.ts", "--profile", "huge"],
    { cwd: join(import.meta.dir, "..", ".."), stdout: "pipe", stderr: "pipe" },
  );
  const [err, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code).toBe(2);
  expect(err).toContain("profile must be smoke or full");
  expect(err).toContain("usage: bun run test:load");
});

test("a load run starts the app with the timings it ships with: what the specs shorten is handed over empty, which the configuration reads as not set", () => {
  expect(Object.keys(SHIPPED_TIMINGS).sort()).toEqual(
    Object.keys(FAST_TIMINGS).sort(),
  );
  const base = {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://u@h/d",
    APP_ROLES: "http",
  };
  const untouched = loadConfig(base).timings;
  expect(
    loadConfig({ ...base, ...FAST_TIMINGS, ...SHIPPED_TIMINGS }).timings,
  ).toEqual(untouched);
  expect(loadConfig({ ...base, ...FAST_TIMINGS }).timings).not.toEqual(
    untouched,
  ); // the timings of the specs are not the shipped ones: the override matters
});

// A system that runs somewhere else (containers, another machine): its queues are named, and its faults are Docker's to make.
test("parseArgs reads the queues and the containers of a system that runs in Docker", () => {
  const cfg = parseArgs([
    "--urls",
    "http://app-1:3000,http://app-2:3000",
    "--database-url",
    "postgres://o:p@postgres:5432/wagering",
    "--queues",
    "http://localstack:4566/000000000000/c.fifo,http://localstack:4566/000000000000/d.fifo,http://localstack:4566/000000000000/e.fifo",
    "--docker-faults",
    "load-postgres-1,load-localstack-1,load",
  ]);
  expect(cfg.queues).toEqual({
    commands: "http://localstack:4566/000000000000/c.fifo",
    dlq: "http://localstack:4566/000000000000/d.fifo",
    events: "http://localstack:4566/000000000000/e.fifo",
  });
  expect(cfg.dockerFaults).toEqual({
    postgres: "load-postgres-1",
    queue: "load-localstack-1",
    network: "load",
  });
});

test.each([
  [
    ["--queues", "http://a/c.fifo,http://a/d.fifo"],
    /--queues takes three urls/,
  ],
  [["--queues", "http://a/c.fifo,nope,http://a/e.fifo"], /"nope" is not a URL/],
  [
    ["--queues", "http://a/c.fifo,http://a/d.fifo,http://a/e.fifo"],
    /--queues needs --urls/,
  ],
  [
    [
      "--urls",
      "http://a",
      "--database-url",
      "postgres://x",
      "--docker-faults",
      "pg,sqs,net",
    ],
    /--docker-faults needs --queues/,
  ],
  [
    [
      "--urls",
      "http://a",
      "--database-url",
      "postgres://x",
      "--queues",
      "http://a/c.fifo,http://a/d.fifo,http://a/e.fifo",
      "--docker-faults",
      "pg,sqs",
    ],
    /--docker-faults takes three names/,
  ],
] as [string[], RegExp][])("parseArgs refuses %j", (args, message) => {
  expect(() => parseArgs(args)).toThrow(message);
});
