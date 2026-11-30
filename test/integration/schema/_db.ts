// What the schema tests stand on: a database cloned from the template that the app's own migrator builds, reached as the owner (to arrange
// and to attack the schema) and as the runtime role (to see what the app is allowed), plus an empty database for the migrator's own tests.
import { afterAll, expect } from "bun:test";
import { appMigrator, MIGRATIONS_DIR } from "../../concurrency/_setup";
import { appUrl } from "../../support/app-role";
import { TEST_ADMIN_URL, waitForPg } from "../../support/compose-wait";
import { assertTestPostgresUrl } from "../../support/env-guard";
import { connectSql, type SqlClient } from "../../support/sql";
import { createSuiteDatabase } from "../../support/suite-database";

export interface SchemaDb {
  name: string;
  url: string;
  owner: SqlClient;
  app: SqlClient; // connected as the runtime role on first use
}

// One database per spec file, created by the first test that asks for it and dropped when the file ends.
export function useSchemaDb(): () => Promise<SchemaDb> {
  let booting: Promise<{ db: SchemaDb; drop(): Promise<void> }> | undefined;
  let appClient: SqlClient | undefined;
  afterAll(async () => {
    const made = await booting?.catch(() => undefined);
    await appClient?.close();
    await made?.drop();
  });
  return async () => {
    booting ??= (async () => {
      await waitForPg();
      const suite = await createSuiteDatabase({
        adminUrl: TEST_ADMIN_URL,
        migrationsDir: MIGRATIONS_DIR,
        runMigrations: appMigrator(),
      });
      const db: SchemaDb = {
        name: suite.name,
        url: suite.url,
        owner: suite.sql,
        get app() {
          return (appClient ??= connectSql(appUrl(suite.url)));
        },
      };
      return { db, drop: suite.drop };
    })();
    return (await booting).db;
  };
}

// An empty database with an allowed name (the guard of the test stack wants `wagering_test` plus a suffix), for what builds a schema itself.
export async function emptyDatabase(): Promise<{
  name: string;
  url: string;
  sql: SqlClient;
  drop(): Promise<void>;
}> {
  assertTestPostgresUrl("adminUrl", TEST_ADMIN_URL);
  const name = `wagering_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const admin = connectSql(TEST_ADMIN_URL);
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.close();
  }
  const u = new URL(TEST_ADMIN_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const sql = connectSql(url);
  let dropped: Promise<void> | undefined;
  const drop = () =>
    (dropped ??= (async () => {
      await sql.close();
      const closer = connectSql(TEST_ADMIN_URL);
      try {
        await closer.query(`drop database if exists ${name} with (force)`);
      } finally {
        await closer.close();
      }
    })());
  return { name, url, sql, drop };
}

// Awaits a statement that must fail and checks the SQLSTATE and, when given, the name of the constraint or trigger behind it.
export async function expectSqlError(
  statement: Promise<unknown>,
  want: { code: string; constraint?: string },
): Promise<void> {
  const outcome = await statement.then(
    () => ({ failed: false as const }),
    (error: { code?: string; constraint?: string; message?: string }) => ({
      failed: true as const,
      error,
    }),
  );
  if (!outcome.failed)
    throw new Error(
      `expected SQLSTATE ${want.code}${want.constraint ? ` (${want.constraint})` : ""}, but the statement succeeded`,
    );
  expect({
    code: outcome.error.code,
    ...(want.constraint === undefined
      ? {}
      : { constraint: outcome.error.constraint }),
  }).toEqual({
    code: want.code,
    ...(want.constraint === undefined ? {} : { constraint: want.constraint }),
  });
}
