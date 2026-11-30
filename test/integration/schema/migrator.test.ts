// The migration runner (plan 2, task 2): versioned pairs of SQL files, applied under an advisory lock, one transaction per file, reversible.
// It is tested on temporary directories of tiny migrations and on empty databases, so nothing here depends on the real schema.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, migrate } from "../../../src/database/migrator";
import { needs } from "../../support/caps";
import { waitForPg } from "../../support/compose-wait";
import { emptyDatabase, expectSqlError } from "./_db";

type TestDatabase = Awaited<ReturnType<typeof emptyDatabase>>;
const databases: TestDatabase[] = [];
const dirs: string[] = [];
beforeAll(() => waitForPg());
afterAll(async () => {
  await Promise.all(databases.map((d) => d.drop()));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const database = async () => {
  const db = await emptyDatabase();
  databases.push(db);
  return db;
};
const migrations = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "wagering-migrations-"));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files))
    writeFileSync(join(dir, name), sql);
  return dir;
};
const pair = (version: string, name: string, up: string, down: string) => ({
  [`${version}_${name}.up.sql`]: up,
  [`${version}_${name}.down.sql`]: down,
});
const table = (n: number) =>
  pair(`000${n}`, `t${n}`, `create table t${n} (id int);`, `drop table t${n};`);
const exists = async (db: TestDatabase, name: string) =>
  (
    await db.sql.query<{ found: string | null }>(
      `select to_regclass('${name}')::text as found`,
    )
  )[0]!.found !== null;
const recorded = async (db: TestDatabase) =>
  (
    await db.sql.query<{ version: string }>(
      "select version from schema_migrations order by version",
    )
  ).map((r) => r.version);

needs("schema")(
  "loadMigrations pairs the files, sorts them, and refuses what does not fit",
  () => {
    const dir = migrations({ ...table(2), ...table(1) });
    const loaded = loadMigrations(dir);
    expect(loaded.map((m) => [m.version, m.name])).toEqual([
      ["0001", "t1"],
      ["0002", "t2"],
    ]);
    expect(loaded[0]).toMatchObject({
      up: "create table t1 (id int);",
      down: "drop table t1;",
    });

    expect(() =>
      loadMigrations(migrations({ "0001_a.up.sql": "select 1" })),
    ).toThrow(/0001_a.*down/);
    expect(() =>
      loadMigrations(migrations({ "0001_a.down.sql": "select 1" })),
    ).toThrow(/0001_a.*up/);
    expect(() =>
      loadMigrations(
        migrations({
          ...pair("0001", "a", "select 1", "select 1"),
          ...pair("0001", "b", "select 1", "select 1"),
        }),
      ),
    ).toThrow(/0001/);
    expect(() =>
      loadMigrations(migrations({ "create-users.sql": "select 1" })),
    ).toThrow(/create-users\.sql/);
    expect(() =>
      loadMigrations(
        migrations({ "1_a.up.sql": "select 1", "1_a.down.sql": "select 1" }),
      ),
    ).toThrow(/1_a/);
    expect(loadMigrations(migrations({ ".gitkeep": "" }))).toEqual([]); // a directory with nothing yet is fine
  },
);

needs("schema")(
  "up applies the pending migrations in order and records them; the next up applies nothing",
  async () => {
    const db = await database();
    const dir = migrations({ ...table(1), ...table(2), ...table(3) });
    const log: string[] = [];
    expect(
      await migrate({
        databaseUrl: db.url,
        direction: "up",
        dir,
        log: (line) => log.push(line),
      }),
    ).toEqual({ applied: ["0001_t1", "0002_t2", "0003_t3"], reverted: [] });
    expect(log).toEqual([
      "applied 0001_t1",
      "applied 0002_t2",
      "applied 0003_t3",
    ]);
    expect(
      await db.sql.query(
        "select version, name from schema_migrations order by version",
      ),
    ).toEqual([
      { version: "0001", name: "t1" },
      { version: "0002", name: "t2" },
      { version: "0003", name: "t3" },
    ]);
    for (const n of [1, 2, 3]) expect(await exists(db, `t${n}`)).toBe(true);
    expect(
      await migrate({ databaseUrl: db.url, direction: "up", dir }),
    ).toEqual({ applied: [], reverted: [] });
  },
);

needs("schema")("up with steps applies only that many", async () => {
  const db = await database();
  const dir = migrations({ ...table(1), ...table(2) });
  expect(
    (await migrate({ databaseUrl: db.url, direction: "up", steps: 1, dir }))
      .applied,
  ).toEqual(["0001_t1"]);
  expect(await recorded(db)).toEqual(["0001"]);
  expect(
    (await migrate({ databaseUrl: db.url, direction: "up", dir })).applied,
  ).toEqual(["0002_t2"]);
});

needs("schema")(
  "a failing migration rolls back its own statements and stops there",
  async () => {
    const db = await database();
    const dir = migrations({
      ...table(1),
      ...pair(
        "0002",
        "boom",
        "create table half (id int); select 1/0;",
        "drop table half;",
      ),
      ...table(3),
    });
    const failure = migrate({ databaseUrl: db.url, direction: "up", dir });
    await expect(failure).rejects.toThrow(/0002_boom/); // the message names the file
    await expectSqlError(failure, { code: "22012" }); // and the SQLSTATE of the cause is kept
    expect(await exists(db, "half")).toBe(false); // nothing of the failing file is left
    expect(await exists(db, "t1")).toBe(true); // what came before stays
    expect(await exists(db, "t3")).toBe(false); // and nothing after it ran
    expect(await recorded(db)).toEqual(["0001"]);
  },
);

needs("schema")(
  "down reverts the last one by default, takes steps or all, and going past the start is a no-op",
  async () => {
    const db = await database();
    const dir = migrations({ ...table(1), ...table(2), ...table(3) });
    await migrate({ databaseUrl: db.url, direction: "up", dir });
    expect(
      await migrate({ databaseUrl: db.url, direction: "down", dir }),
    ).toEqual({ applied: [], reverted: ["0003_t3"] });
    expect(await recorded(db)).toEqual(["0001", "0002"]);
    expect(await exists(db, "t3")).toBe(false);
    expect(
      (await migrate({ databaseUrl: db.url, direction: "down", steps: 2, dir }))
        .reverted,
    ).toEqual(["0002_t2", "0001_t1"]);
    expect(await recorded(db)).toEqual([]);
    expect(
      await migrate({ databaseUrl: db.url, direction: "down", dir }),
    ).toEqual({ applied: [], reverted: [] });
    await migrate({ databaseUrl: db.url, direction: "up", dir });
    expect(
      (
        await migrate({
          databaseUrl: db.url,
          direction: "down",
          steps: "all",
          dir,
        })
      ).reverted,
    ).toEqual(["0003_t3", "0002_t2", "0001_t1"]);
    for (const n of [1, 2, 3]) expect(await exists(db, `t${n}`)).toBe(false);
  },
);

needs("schema")("two concurrent ups apply each migration once", async () => {
  const db = await database();
  const dir = migrations(
    pair(
      "0001",
      "counter",
      "create table counter (n int); insert into counter values (1);",
      "drop table counter;",
    ),
  );
  const [a, b] = await Promise.all([
    migrate({ databaseUrl: db.url, direction: "up", dir }),
    migrate({ databaseUrl: db.url, direction: "up", dir }),
  ]);
  expect([...a.applied, ...b.applied]).toEqual(["0001_counter"]); // exactly once between them, and neither failed
  expect(await db.sql.query("select count(*)::int as n from counter")).toEqual([
    { n: 1 },
  ]);
});

needs("schema")(
  "a version recorded in the database but missing from the directory is an error",
  async () => {
    const db = await database();
    await migrate({
      databaseUrl: db.url,
      direction: "up",
      dir: migrations({ ...table(1), ...table(2) }),
    });
    await expect(
      migrate({
        databaseUrl: db.url,
        direction: "up",
        dir: migrations({ ...table(1) }),
      }),
    ).rejects.toThrow(/0002/);
  },
);

needs("schema")(
  "a pending migration older than one already applied is an error, not a silent out-of-order apply",
  async () => {
    const db = await database();
    await migrate({
      databaseUrl: db.url,
      direction: "up",
      dir: migrations({ ...table(2) }),
    });
    await expect(
      migrate({
        databaseUrl: db.url,
        direction: "up",
        dir: migrations({ ...table(1), ...table(2) }),
      }),
    ).rejects.toThrow(/0001/);
    expect(await exists(db, "t1")).toBe(false);
  },
);

// What a migration may rely on: the password of the runtime role arrives as a session setting, so it is never in a file that is committed.
const readsPassword = pair(
  "0001",
  "probe",
  "create table seen as select current_setting('app.wagering_app_password', true) as pw;",
  "drop table seen;",
);
const seenPassword = async (db: TestDatabase) =>
  (await db.sql.query<{ pw: string | null }>("select pw from seen"))[0]!.pw;

needs("schema")(
  "the runner hands the password of the runtime role to the migrations as a session setting, and only when it has one",
  async () => {
    const [a, b] = [await database(), await database()];
    await migrate({
      databaseUrl: a.url,
      direction: "up",
      dir: migrations(readsPassword),
      appRolePassword: "not-in-a-file",
    });
    expect(await seenPassword(a)).toBe("not-in-a-file");
    await migrate({
      databaseUrl: b.url,
      direction: "up",
      dir: migrations(readsPassword),
    });
    expect((await seenPassword(b)) ?? "").toBe("");
  },
);

const runCli = async (args: string[], env: Record<string, string>) => {
  const proc = Bun.spawn(
    [process.execPath, "src/database/migrate.ts", ...args],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "test",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
};

needs("schema")(
  "the command line applies and reverts, and fails with a message and exit 1 when it cannot",
  async () => {
    const db = await database();
    const dir = migrations({ ...table(1), ...table(2) });
    const up = await runCli(["up", "--dir", dir], { DATABASE_URL: db.url });
    expect([up.code, up.out]).toEqual([
      0,
      "applied 0001_t1\napplied 0002_t2\n",
    ]);
    expect(await recorded(db)).toEqual(["0001", "0002"]);
    const nothing = await runCli(["up", "--dir", dir], {
      DATABASE_URL: db.url,
    });
    expect([nothing.code, nothing.out]).toEqual([0, "nothing to apply\n"]);
    const down = await runCli(["down", "all", "--dir", dir], {
      DATABASE_URL: db.url,
    });
    expect([down.code, down.out]).toEqual([
      0,
      "reverted 0002_t2\nreverted 0001_t1\n",
    ]);

    const withSecret = await runCli(
      ["up", "--dir", migrations(readsPassword)],
      { DATABASE_URL: db.url, APP_DB_PASSWORD: "from-the-environment" },
    );
    expect(withSecret.code).toBe(0);
    expect(await seenPassword(db)).toBe("from-the-environment"); // the command line reads APP_DB_PASSWORD and passes it on

    const unreachable = await runCli(["up", "--dir", dir], {
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:1/nothing",
    });
    expect(unreachable.code).toBe(1);
    expect(unreachable.err).not.toBe("");
    expect((await runCli(["up", "--dir", dir], {})).code).toBe(1); // no DATABASE_URL
    expect((await runCli(["sideways"], { DATABASE_URL: db.url })).code).toBe(1);
  },
);
