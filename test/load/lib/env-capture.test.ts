import { afterAll, beforeAll, expect, test } from "bun:test";
import { arch, cpus, release, totalmem, type as osType } from "node:os";
import { connectSql, type SqlClient } from "../../support/sql";
import { TEST_ADMIN_URL, waitForPg } from "../../support/compose-wait";
import { captureEnvironment, knownFromEnv, runCommand } from "./env-capture";

let sql: SqlClient;
beforeAll(async () => {
  await waitForPg();
  sql = connectSql(TEST_ADMIN_URL);
});
afterAll(() => sql.close());

const show = async (name: string) =>
  (
    await sql.query<{ v: string }>(`select current_setting($1) as v`, [name])
  )[0]!.v;

test("captureEnvironment reports fsync and synchronous_commit", async () => {
  const info = await captureEnvironment({ sql, instances: 3 });
  expect(info.postgres.fsync).toBe(await show("fsync"));
  expect(info.postgres.synchronousCommit).toBe(
    await show("synchronous_commit"),
  );
  expect(info.postgres.sharedBuffers).toBe(await show("shared_buffers"));
  expect(info.postgres.maxConnections).toBe(await show("max_connections"));
  expect(info.postgres.version).toMatch(/^PostgreSQL 19/); // the major of docker-compose.test.yml
  expect(info.postgres.fsync).toBe("off"); // the compose stack of the tests: the report must not hide it
});

test("captureEnvironment reports the machine and the run", async () => {
  const info = await captureEnvironment({
    sql,
    instances: 3,
    extra: { profile: "smoke", pool: "10" },
  });
  expect(info.cpu.cores).toBe(cpus().length);
  expect(info.cpu.model).toBe(cpus()[0]!.model);
  expect(info.memoryGb).toBeCloseTo(totalmem() / 1024 ** 3, 1);
  expect(info.os).toBe(`${osType()} ${release()} ${arch()}`);
  expect(info.bun).toBe(Bun.version);
  expect(info.instances).toBe(3);
  expect(info.extra).toEqual({ profile: "smoke", pool: "10" });
  expect(info.git.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(typeof info.git.dirty).toBe("boolean");
});

test("commands that give an answer are read, and commands that do not are said to be missing instead of failing the run", async () => {
  const answers: Record<string, string | undefined> = {
    "docker --version": "Docker version 27.1.1, build 6312585\n",
    "git rev-parse HEAD": "a".repeat(40) + "\n",
    "git status --porcelain": " M src/x.ts\n",
  };
  const asked: string[] = [];
  const run = async (cmd: string[]) => (
    asked.push(cmd.join(" ")),
    answers[cmd.join(" ")]
  );
  const info = await captureEnvironment({ sql, instances: 1, run });
  expect(info.docker).toBe("Docker version 27.1.1, build 6312585");
  expect(info.git).toEqual({ sha: "a".repeat(40), dirty: true });
  expect(asked).toEqual(
    expect.arrayContaining([
      "docker --version",
      "git rev-parse HEAD",
      "git status --porcelain",
    ]),
  );

  const nothing = await captureEnvironment({
    sql,
    instances: 1,
    run: async () => undefined,
  });
  expect([nothing.docker, nothing.git.sha, nothing.git.dirty]).toEqual([
    "unavailable",
    "unknown",
    false,
  ]);
  const empty = await captureEnvironment({
    sql,
    instances: 1,
    run: async (cmd) =>
      cmd.join(" ") === "git rev-parse HEAD" ? "\n" : undefined,
  });
  expect(empty.git.sha).toBe("unknown"); // a git that printed nothing
  const clean = await captureEnvironment({
    sql,
    instances: 1,
    run: async (cmd) =>
      cmd.join(" ") === "git status --porcelain" ? "" : answers[cmd.join(" ")],
  });
  expect(clean.git.dirty).toBe(false);
  // a document that changed does not change what is measured: only the rest of the tree makes a commit not reproduce a run
  const status = (text: string) => async (cmd: string[]) =>
    cmd.join(" ") === "git status --porcelain" ? text : answers[cmd.join(" ")];
  const documents = await captureEnvironment({
    sql,
    instances: 1,
    run: status(
      " M README.md\n?? docs/LOAD-TEST.md\n M docs/adr/0011-outbox.md\nR  README.md -> docs/CHALLENGE.md\n",
    ),
  });
  expect(documents.git.dirty).toBe(false);
  const both = await captureEnvironment({
    sql,
    instances: 1,
    run: status(" M README.md\n M src/x.ts\n"),
  });
  expect(both.git.dirty).toBe(true);
  const moved = await captureEnvironment({
    sql,
    instances: 1,
    run: status("R  docs/a.md -> src/a.ts\n"),
  });
  expect(moved.git.dirty).toBe(true);
});

test("the real commands run: a Docker that is installed is named", async () => {
  const info = await captureEnvironment({ sql, instances: 1 });
  expect(info.docker).toMatch(/^Docker version |^unavailable$/);
});

test("runCommand gives what the command printed, and nothing when it is not there or does not succeed", async () => {
  expect(await runCommand(["sh", "-c", "echo hello"])).toBe("hello\n");
  expect(await runCommand(["sh", "-c", "echo hello; exit 3"])).toBeUndefined();
  expect(
    await runCommand(["a-command-that-does-not-exist-anywhere"]),
  ).toBeUndefined();
});

// A run made inside a container has no git and no docker command: whoever started it says what it knows, and that is not asked of the machine.
test("what the caller already knows is taken as said, and the machine is not asked for it", async () => {
  const asked: string[] = [];
  const run = async (cmd: string[]) => (asked.push(cmd.join(" ")), undefined);
  const info = await captureEnvironment({
    sql,
    instances: 3,
    run,
    known: {
      gitSha: "b".repeat(40),
      gitDirty: false,
      docker: "Docker version 29.1.3, build f52814d",
    },
  });
  expect(info.git).toEqual({ sha: "b".repeat(40), dirty: false });
  expect(info.docker).toBe("Docker version 29.1.3, build f52814d");
  expect(asked).toEqual([]);
  const partly = await captureEnvironment({
    sql,
    instances: 3,
    run,
    known: { gitSha: "c".repeat(40) },
  });
  expect(partly.git).toEqual({ sha: "c".repeat(40), dirty: false }); // nobody said the tree was modified, and nobody can ask
  expect(asked).toEqual(["git status --porcelain", "docker --version"]);
});

test("knownFromEnv reads what the starter of a container run passes on, and nothing when it passed nothing", () => {
  expect(knownFromEnv({})).toEqual({});
  expect(
    knownFromEnv({
      LOAD_GIT_SHA: "d".repeat(40),
      LOAD_GIT_DIRTY: "true",
      LOAD_DOCKER_VERSION: "Docker version 29",
    }),
  ).toEqual({
    gitSha: "d".repeat(40),
    gitDirty: true,
    docker: "Docker version 29",
  });
  expect(
    knownFromEnv({ LOAD_GIT_SHA: "d".repeat(40), LOAD_GIT_DIRTY: "false" }),
  ).toEqual({ gitSha: "d".repeat(40), gitDirty: false });
  expect(knownFromEnv({ LOAD_GIT_SHA: "" })).toEqual({});
});
