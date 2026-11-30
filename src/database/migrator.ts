// The migration runner. Migrations are pairs of hand-written SQL files, `NNNN_name.up.sql` and `NNNN_name.down.sql`: the ORM cannot emit
// triggers or partial indexes, and the schema is where the guarantees live. The runner takes an advisory lock (two processes that start
// together apply each file once), records versions in `schema_migrations`, and runs every file in its own transaction.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

export interface Migration {
  version: string;
  name: string;
  up: string;
  down: string;
}
export interface MigrateOptions {
  databaseUrl: string;
  direction: "up" | "down";
  steps?: number | "all"; // default: all pending for up, one for down
  dir?: string;
  // The password of the runtime role, from the deployment. It reaches the migrations as the session setting `app.wagering_app_password`, so
  // no file of the repository holds a password. Statements that carry it show up in the server log when statements are logged: the usual
  // caveat of setting a role password from SQL.
  appRolePassword?: string;
  log?: (line: string) => void;
}

export const DEFAULT_MIGRATIONS_DIR = join(import.meta.dir, "migrations");
const FILE = /^(\d{4})_([a-z0-9_]+)\.(up|down)\.sql$/;
const LOCK = "select pg_advisory_lock(hashtext('wagering:migrations'))";

// A failed migration: the message names the file, `code` and `constraint` are those of the database error behind it.
export class MigrationError extends Error {
  code?: string;
  constraint?: string;
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "MigrationError";
    const db = cause as { code?: string; constraint?: string } | undefined;
    this.code = db?.code;
    this.constraint = db?.constraint;
  }
}

export function loadMigrations(dir: string): Migration[] {
  const found = new Map<string, { name: string; up?: string; down?: string }>();
  for (const file of readdirSync(dir).sort()) {
    if (file === ".gitkeep") continue;
    const match = FILE.exec(file);
    if (!match)
      throw new Error(
        `migration file "${file}" does not match NNNN_name.up.sql or NNNN_name.down.sql`,
      );
    const [, version, name, direction] = match as unknown as [
      string,
      string,
      string,
      "up" | "down",
    ];
    const entry = found.get(version) ?? { name };
    if (entry.name !== name)
      throw new Error(
        `version ${version} is used by two migrations, "${entry.name}" and "${name}"`,
      );
    entry[direction] = readFileSync(join(dir, file), "utf8");
    found.set(version, entry);
  }
  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([version, entry]) => {
      if (entry.up === undefined)
        throw new Error(
          `migration ${version}_${entry.name} has a down file but no up file`,
        );
      if (entry.down === undefined)
        throw new Error(
          `migration ${version}_${entry.name} has an up file but no down file`,
        );
      return { version, name: entry.name, up: entry.up, down: entry.down };
    });
}

async function run(
  client: Client,
  m: Migration,
  direction: "up" | "down",
): Promise<void> {
  await client.query("begin");
  try {
    // the file goes in as one simple-protocol query: it holds DO blocks and function bodies, which cannot be split on `;`
    await client.query(direction === "up" ? m.up : m.down);
    if (direction === "up")
      await client.query(
        "insert into schema_migrations (version, name) values ($1, $2)",
        [m.version, m.name],
      );
    else
      await client.query("delete from schema_migrations where version = $1", [
        m.version,
      ]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw new MigrationError(
      `migration ${m.version}_${m.name} (${direction}) failed: ${(error as Error).message}`,
      error,
    );
  }
}

export async function migrate(
  o: MigrateOptions,
): Promise<{ applied: string[]; reverted: string[] }> {
  const migrations = loadMigrations(o.dir ?? DEFAULT_MIGRATIONS_DIR);
  const log = o.log ?? (() => {});
  const client = new Client({ connectionString: o.databaseUrl });
  await client.connect();
  try {
    await client.query(LOCK); // held until the connection ends; a second runner waits here and then finds nothing to do
    if (o.appRolePassword)
      await client.query(
        "select set_config('app.wagering_app_password', $1, false)",
        [o.appRolePassword],
      );
    await client.query(
      "create table if not exists schema_migrations (version text primary key, name text not null, applied_at timestamptz not null default now())",
    );
    const done = new Set(
      (
        await client.query<{ version: string }>(
          "select version from schema_migrations",
        )
      ).rows.map((r) => r.version),
    );
    for (const version of done) {
      if (!migrations.some((m) => m.version === version))
        throw new MigrationError(
          `schema_migrations has version ${version} but the migrations directory has no such migration`,
        );
    }
    const label = (m: Migration) => `${m.version}_${m.name}`;

    if (o.direction === "up") {
      const pending = migrations.filter((m) => !done.has(m.version));
      const newest = [...done].sort().at(-1);
      const behind = pending.find(
        (m) => newest !== undefined && m.version < newest,
      );
      if (behind)
        throw new MigrationError(
          `migration ${label(behind)} is pending but ${newest} is already applied: refusing to apply out of order`,
        );
      const todo =
        o.steps === undefined || o.steps === "all"
          ? pending
          : pending.slice(0, o.steps);
      for (const m of todo) {
        await run(client, m, "up");
        log(`applied ${label(m)}`);
      }
      return { applied: todo.map(label), reverted: [] };
    }

    const stack = migrations.filter((m) => done.has(m.version)).reverse();
    const steps = o.steps ?? 1;
    const todo = steps === "all" ? stack : stack.slice(0, steps);
    for (const m of todo) {
      await run(client, m, "down");
      log(`reverted ${label(m)}`);
    }
    return { applied: [], reverted: todo.map(label) };
  } finally {
    await client.end();
  }
}
