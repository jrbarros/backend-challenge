import { expect, test } from "bun:test";

// The child is a real `bun test` run from the repo root, so bunfig.toml decides whether the guard runs.
const run = (env: Record<string, string>) => {
  const r = Bun.spawnSync(["bun", "test", "test/support/caps.test.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
  };
};

test("bun test refuses to start when DATABASE_URL is not the test database", () => {
  const r = run({ DATABASE_URL: "postgres://u:p@127.0.0.1:5432/production" });
  expect(r.code).not.toBe(0);
  expect(r.out).toMatch(/refusing to run: DATABASE_URL port/);
});

test("bun test starts when the environment is the test one", () => {
  const r = run({
    DATABASE_URL: "postgres://u:p@127.0.0.1:55432/wagering_test_ab12cd34",
  });
  expect(r.code).toBe(0);
});
