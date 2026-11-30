// A database for tests that run the application's own code in the test process: the schema database of plan 2 and a `Database` of the app
// connected to it as the runtime role (a missing grant fails here, not in production), with every statement it issues recorded in `queries`.
import { afterAll } from "bun:test";
import { Database, type DatabaseOptions } from "../../src/database/database";
import { useSchemaDb } from "../integration/schema/_db";
import { appUrl } from "./app-role";
import type { SqlClient } from "./sql";

export interface AppDb {
  db: Database;
  owner: SqlClient; // for arranging, attacking and checking, as the owner of the schema
  url: string; // the owner's URL
  name: string;
  queries: string[];
}

export function useAppDb(
  options: Partial<DatabaseOptions> = {},
): () => Promise<AppDb> {
  const schema = useSchemaDb();
  let made: Promise<AppDb> | undefined;
  afterAll(async () => {
    const app = await made?.catch(() => undefined);
    await app?.db.close().catch(() => undefined); // the schema database may be dropped under it: its connections are gone already
  });
  return () =>
    (made ??= (async () => {
      const s = await schema();
      const queries: string[] = [];
      const db = await Database.create({
        databaseUrl: appUrl(s.url),
        poolMax: 5,
        acquireTimeoutMs: 3_000,
        lockTimeoutMs: 2_000,
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
        onQuery: (sql) => void queries.push(sql),
        ...options,
      });
      return { db, owner: s.owner, url: s.url, name: s.name, queries };
    })());
}
