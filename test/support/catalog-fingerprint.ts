// A fingerprint of the schema as PostgreSQL itself describes it: columns, constraints, indexes, triggers, the functions of schema public and
// the table privileges of the runtime role. Two databases with the same fingerprint have the same schema, whatever way they got there; the
// test of the migrations compares `up` with `up, down, up`, and `down` with an empty database. schema_migrations (the runner's own table)
// is left out: it exists in both and says nothing about the schema.
import { createHash } from "node:crypto";
import { APP_ROLE } from "./app-role";
import type { SqlClient } from "./sql";

const SECTIONS: [string, string][] = [
  [
    "columns",
    `select table_name, column_name, data_type, is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale, is_identity, identity_generation
               from information_schema.columns where table_schema = 'public' and table_name <> 'schema_migrations' order by table_name, column_name`,
  ],
  [
    "constraints",
    `select conrelid::regclass::text as table_name, conname, pg_get_constraintdef(oid) as definition
                   from pg_constraint where connamespace = 'public'::regnamespace and conrelid::regclass::text <> 'schema_migrations' order by 1, 2`,
  ],
  [
    "indexes",
    `select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' and tablename <> 'schema_migrations' order by 1, 2`,
  ],
  [
    "triggers",
    `select tgrelid::regclass::text as table_name, tgname, pg_get_triggerdef(oid) as definition
                from pg_trigger where not tgisinternal and tgrelid::regclass::text <> 'schema_migrations' order by 1, 2`,
  ],
  [
    "functions",
    `select proname, pg_get_functiondef(oid) as definition from pg_proc where pronamespace = 'public'::regnamespace order by 1`,
  ],
  [
    "grants",
    `select table_name, privilege_type from information_schema.role_table_grants
              where grantee = '${APP_ROLE}' and table_schema = 'public' and table_name <> 'schema_migrations' order by 1, 2`,
  ],
];

export async function catalogFingerprint(
  sql: SqlClient,
): Promise<{ hash: string; text: string }> {
  const parts: string[] = [];
  for (const [name, query] of SECTIONS) {
    parts.push(`## ${name}`);
    for (const row of await sql.query(query))
      parts.push(JSON.stringify(Object.values(row)));
  }
  const text = parts.join("\n");
  return { hash: createHash("sha256").update(text).digest("hex"), text };
}
