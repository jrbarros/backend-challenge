import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { assertTestEnvironment, assertTestPostgresUrl } from "./env-guard";
import { connectSql, type SqlClient } from "./sql";

export type MigrationRunner = (databaseUrl: string) => Promise<void>;
export interface SuiteDatabase {
  name: string;
  url: string;
  sql: SqlClient;
  drop(): Promise<void>;
}
interface SuiteOptions {
  adminUrl: string;
  migrationsDir: string;
  runMigrations: MigrationRunner;
}

const withDatabase = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

async function withAdmin<T>(
  adminUrl: string,
  fn: (admin: Client) => Promise<T>,
): Promise<T> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

// The template is named after the bytes of the migration files, so a changed migration builds a new one.
// shortcut: the runner is not part of the hash; a fix in the runner alone keeps a stale template until infra:down.
export function templateName(migrationsDir: string): string {
  const files = (readdirSync(migrationsDir, { recursive: true }) as string[])
    .filter((f) => statSync(join(migrationsDir, f)).isFile())
    .sort();
  if (!files.length) throw new Error(`no migration files in ${migrationsDir}`);
  const hash = createHash("sha1");
  for (const f of files)
    hash
      .update(`${f}\0`)
      .update(readFileSync(join(migrationsDir, f)))
      .update("\0");
  return `wagering_tmpl_${hash.digest("hex").slice(0, 12)}`;
}

// Runs under the advisory lock held by `admin`. The template is built under another name and renamed when complete,
// so a template that exists is always whole, even after a crash in the middle of the migrations.
async function ensureTemplate(
  admin: Client,
  opts: SuiteOptions,
  template: string,
): Promise<void> {
  await admin.query("select pg_advisory_lock(hashtext($1))", [template]);
  if (
    (
      await admin.query("select 1 from pg_database where datname = $1", [
        template,
      ])
    ).rowCount
  )
    return;
  const building = `${template}_building`;
  await admin.query(`drop database if exists ${building} with (force)`);
  await admin.query(`create database ${building}`);
  try {
    await opts.runMigrations(withDatabase(opts.adminUrl, building));
    await admin.query(`alter database ${building} rename to ${template}`);
  } catch (error) {
    await admin.query(`drop database if exists ${building} with (force)`);
    throw error;
  }
}

// shortcut: clones are made under the same lock as the template, so parallel suites clone one after the other (about 50 ms each).
export async function createSuiteDatabase(
  opts: SuiteOptions,
): Promise<SuiteDatabase> {
  assertTestEnvironment(process.env);
  assertTestPostgresUrl("adminUrl", opts.adminUrl);
  const template = templateName(opts.migrationsDir);
  const name = `wagering_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  await withAdmin(opts.adminUrl, async (admin) => {
    await ensureTemplate(admin, opts, template);
    await admin.query(`create database ${name} template ${template}`);
  });
  const url = withDatabase(opts.adminUrl, name);
  const sql = connectSql(url);
  let dropped: Promise<void> | undefined;
  const drop = () =>
    (dropped ??= (async () => {
      await sql.close();
      await withAdmin(opts.adminUrl, (admin) =>
        admin.query(`drop database if exists ${name} with (force)`),
      );
    })());
  return { name, url, sql, drop };
}

// Applies the *.sql files of a directory in name order, one simple-query round trip (one implicit transaction) per file.
export function sqlFilesRunner(dir: string): MigrationRunner {
  return async (databaseUrl) => {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (const f of files) {
        try {
          await client.query(readFileSync(join(dir, f), "utf8"));
        } catch (error) {
          throw new Error(`${f}: ${(error as Error).message}`, {
            cause: error,
          });
        }
      }
    } finally {
      await client.end();
    }
  };
}
