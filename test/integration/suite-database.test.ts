import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { TEST_ADMIN_URL, waitForPg } from "../support/compose-wait";
import { assertTestEnvironment, EnvGuardError } from "../support/env-guard";
import { connectSql } from "../support/sql";
import {
  createSuiteDatabase,
  type MigrationRunner,
  type SuiteDatabase,
  sqlFilesRunner,
  templateName,
} from "../support/suite-database";

const FIXTURES = `${import.meta.dir}/../support/fixtures/migrations`;
const PROBE_SQL = readFileSync(`${FIXTURES}/001-create-probe.sql`, "utf8");

const made: SuiteDatabase[] = [];
const dirs: string[] = [];
const templates: string[] = []; // the fresh templates of this run, dropped at the end so repeated runs do not pile them up
const admin = connectSql(TEST_ADMIN_URL);
beforeAll(() => waitForPg());
afterAll(async () => {
  await Promise.all(made.map((d) => d.drop()));
  for (const t of templates)
    await admin.query(`drop database if exists ${t} with (force)`);
  await admin.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const opts = (
  dir = FIXTURES,
  runMigrations: MigrationRunner = sqlFilesRunner(dir),
) => ({ adminUrl: TEST_ADMIN_URL, migrationsDir: dir, runMigrations });
const make = async (o = opts()) => {
  const db = await createSuiteDatabase(o);
  made.push(db);
  return db;
};
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "wagering-migrations-"));
  dirs.push(dir);
  return dir;
};
// The probe migration with bytes nobody used before, so its template does not exist yet.
const freshMigrations = () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "001-create-probe.sql"),
    `-- ${crypto.randomUUID()}\n${PROBE_SQL}`,
  );
  templates.push(templateName(dir));
  return dir;
};
const databaseExists = async (name: string) =>
  (await admin.query("select 1 from pg_database where datname = $1", [name]))
    .length === 1;
const templateCount = async (dir: string) =>
  (
    await admin.query<{ n: number }>(
      "select count(*)::int as n from pg_database where datname = $1",
      [templateName(dir)],
    )
  )[0].n;

test("two suites never see each other's rows", async () => {
  const [a, b] = [await make(), await make()];
  await a.sql.query("insert into probe(v) values ('a')");
  expect(await a.sql.query("select * from probe")).toHaveLength(1);
  expect(await b.sql.query("select * from probe")).toHaveLength(0);
});

test("a suite database has a name the guard accepts, a URL that reaches it and the migrated schema", async () => {
  const db = await make();
  expect(db.name).toMatch(/^wagering_test_[0-9a-f]{8}$/);
  expect(new URL(db.url).pathname).toBe(`/${db.name}`);
  expect(() =>
    assertTestEnvironment({ NODE_ENV: "test", DATABASE_URL: db.url }),
  ).not.toThrow();
  expect(await db.sql.query("select current_database() as name")).toEqual([
    { name: db.name },
  ]);
  expect(await db.sql.query("select * from probe")).toEqual([]);
  expect((await make()).name).not.toBe(db.name);
});

test("the template is created once per migrations hash, even when suites start in parallel", async () => {
  const dir = freshMigrations();
  let runs = 0;
  const counted: MigrationRunner = async (url) => {
    runs++;
    await sqlFilesRunner(dir)(url);
  };
  const dbs = await Promise.all(
    [1, 2, 3, 4].map(() => make(opts(dir, counted))),
  );
  expect(runs).toBe(1);
  expect(await templateCount(dir)).toBe(1);
  expect(new Set(dbs.map((d) => d.name)).size).toBe(4);
  for (const db of dbs)
    expect(await db.sql.query("select * from probe")).toEqual([]);
  await make(opts(dir, counted)); // a later suite finds the template and does not migrate again
  expect(runs).toBe(1);
});

test("changing a migration file creates a different template name (content, name, extra or nested file)", () => {
  const base = freshMigrations();
  const baseName = templateName(base);
  expect(baseName).toMatch(/^wagering_tmpl_[0-9a-f]{12}$/);
  const variant = (change: (dir: string) => void) => {
    const dir = tempDir();
    cpSync(base, dir, { recursive: true });
    change(dir);
    return templateName(dir);
  };
  expect(variant(() => {})).toBe(baseName); // same bytes in another place: same template
  expect(
    variant((d) => appendFileSync(join(d, "001-create-probe.sql"), "\n")),
  ).not.toBe(baseName);
  expect(
    variant((d) =>
      renameSync(
        join(d, "001-create-probe.sql"),
        join(d, "002-create-probe.sql"),
      ),
    ),
  ).not.toBe(baseName);
  expect(
    variant((d) => writeFileSync(join(d, "002-more.sql"), "select 1;")),
  ).not.toBe(baseName);
  expect(
    variant((d) => {
      mkdirSync(join(d, "sub"));
      writeFileSync(join(d, "sub", "003.sql"), "select 1;");
    }),
  ).not.toBe(baseName);
});

test("an empty migrations directory is refused", async () => {
  await expect(createSuiteDatabase(opts(tempDir()))).rejects.toThrow(
    /no migration files/,
  );
});

test("drop removes the database even with open connections", async () => {
  const db = await createSuiteDatabase(opts());
  const stray = new Client({ connectionString: db.url }); // a client the suite pool does not know, like an app instance
  stray.on("error", () => {}); // the server kills it on drop
  await stray.connect();
  await db.drop();
  expect(await databaseExists(db.name)).toBe(false);
  await expect(stray.query("select 1")).rejects.toThrow();
  await expect(db.sql.query("select 1")).rejects.toThrow(/after calling end/); // drop closed the suite pool
  await db.drop(); // dropping twice is a no-op
});

test("the guard rejects an admin URL that is not the test server", async () => {
  await expect(
    createSuiteDatabase({
      ...opts(),
      adminUrl: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
    }),
  ).rejects.toThrow(EnvGuardError);
  await expect(
    createSuiteDatabase({
      ...opts(),
      adminUrl: TEST_ADMIN_URL.replace("127.0.0.1", "db.example.com"),
    }),
  ).rejects.toThrow(EnvGuardError);
});

test("createSuiteDatabase refuses to run when NODE_ENV is not test", async () => {
  const saved = process.env.NODE_ENV as string;
  process.env.NODE_ENV = "production";
  try {
    await expect(createSuiteDatabase(opts())).rejects.toThrow(EnvGuardError);
  } finally {
    process.env.NODE_ENV = saved;
  }
});

test("a failing migration leaves no template behind and the next run builds it again", async () => {
  const dir = freshMigrations();
  const failing: MigrationRunner = async (url) => {
    await sqlFilesRunner(dir)(url);
    throw new Error("migration blew up");
  };
  await expect(createSuiteDatabase(opts(dir, failing))).rejects.toThrow(
    "migration blew up",
  );
  expect(await databaseExists(templateName(dir))).toBe(false);
  expect(await databaseExists(`${templateName(dir)}_building`)).toBe(false);
  expect(
    await (await make(opts(dir))).sql.query("select * from probe"),
  ).toEqual([]);
});

test("a half-built database left by a crashed run does not block the next run", async () => {
  const dir = freshMigrations();
  await admin.query(`create database ${templateName(dir)}_building`);
  expect(
    await (await make(opts(dir))).sql.query("select * from probe"),
  ).toEqual([]);
  expect(await databaseExists(`${templateName(dir)}_building`)).toBe(false);
});

test("sqlFilesRunner applies the .sql files in name order and ignores other files", async () => {
  const dir = tempDir();
  const names = [
    "m07",
    "m02",
    "m11",
    "m00",
    "m05",
    "m09",
    "m01",
    "m10",
    "m03",
    "m08",
    "m04",
    "m06",
  ]; // readdir does not return them sorted
  for (const n of names) {
    writeFileSync(
      join(dir, `${n}.sql`),
      n === "m00"
        ? "create table steps (id serial primary key, n text);"
        : `insert into steps(n) values ('${n}');`,
    );
  }
  writeFileSync(join(dir, "notes.txt"), "this is not sql");
  const db = await make();
  await sqlFilesRunner(dir)(db.url);
  const rows = await db.sql.query<{ n: string }>(
    "select n from steps order by id",
  );
  expect(rows.map((r) => r.n)).toEqual([...names].sort().slice(1));
});

test("sqlFilesRunner names the file that failed", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "001-bad.sql"),
    "select * from table_that_does_not_exist;",
  );
  const db = await make();
  await expect(sqlFilesRunner(dir)(db.url)).rejects.toThrow(
    /001-bad\.sql.*table_that_does_not_exist/s,
  );
});
