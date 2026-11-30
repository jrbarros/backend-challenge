// I-1.10: the entities and the catalog do not drift apart. The read side of the service maps six tables with MikroORM; the migrations are the
// other half. Every mapped table and column must exist with a compatible type and nullability, and every column of a mapped table must be
// mapped (a column nobody reads through the ORM is fine to the money path, which writes SQL, but it is a column somebody added and forgot).
import { expect } from "bun:test";
import { ENTITIES } from "../../../src/database/entities";
import { createOrm } from "../../../src/database/orm";
import { needs } from "../../support/caps";
import type { SqlClient } from "../../support/sql";
import { useSchemaDb } from "./_db";

const db = useSchemaDb();

interface Mapped {
  table: string;
  props: { column: string; type: string; nullable: boolean }[];
}
// What MikroORM discovers from the schemas, without a connection (the pool connects on first use, and nothing here uses it).
async function mapped(): Promise<Mapped[]> {
  const orm = await createOrm({
    databaseUrl: "postgres://unused:unused@127.0.0.1:1/unused",
    entities: ENTITIES,
  });
  try {
    return Object.values(orm.getMetadata().getAll()).map((meta) => ({
      table: meta.tableName,
      props: meta.props.map((p) => ({
        column: p.fieldNames[0]!,
        type: p.columnTypes[0]!,
        nullable: !!p.nullable,
      })),
    }));
  } finally {
    await orm.close();
  }
}

interface Column {
  table_name: string;
  column_name: string;
  udt_name: string;
  is_nullable: "YES" | "NO";
  numeric_precision: number | null;
  numeric_scale: number | null;
}
const UDT: Record<string, string> = {
  uuid: "uuid",
  text: "text",
  int: "int4",
  bigint: "int8",
  timestamptz: "timestamptz",
  jsonb: "jsonb",
};
// The type the ORM expects, as information_schema says it: `numeric(20,2)` is udt numeric with precision 20 and scale 2. A type this table does
// not know is a finding too: the table grows with the schema, on purpose.
function typeProblem(type: string, c: Column): string | undefined {
  const numeric = /^numeric\((\d+),\s*(\d+)\)$/.exec(type);
  if (numeric)
    return c.udt_name === "numeric" &&
      c.numeric_precision === Number(numeric[1]) &&
      c.numeric_scale === Number(numeric[2])
      ? undefined
      : `mapped as ${type}, in the database ${c.udt_name}(${c.numeric_precision},${c.numeric_scale})`;
  const udt = UDT[type];
  if (udt === undefined)
    return `mapped as ${type}, a type this check does not know`;
  return c.udt_name === udt
    ? undefined
    : `mapped as ${type}, in the database ${c.udt_name}`;
}

async function driftOf(sql: SqlClient, tables: Mapped[]): Promise<string[]> {
  const columns = await sql.query<Column>(
    `select table_name, column_name, udt_name, is_nullable, numeric_precision, numeric_scale from information_schema.columns where table_schema = 'public' and table_name = any($1)`,
    [tables.map((t) => t.table)],
  );
  const findings: string[] = [];
  for (const { table, props } of tables) {
    const have = columns.filter((c) => c.table_name === table);
    if (have.length === 0)
      findings.push(`${table}: mapped, and not in the database`);
    for (const prop of props) {
      const column = have.find((c) => c.column_name === prop.column);
      if (!column) {
        findings.push(
          `${table}.${prop.column}: mapped, and not in the database`,
        );
        continue;
      }
      const problem = typeProblem(prop.type, column);
      if (problem) findings.push(`${table}.${prop.column}: ${problem}`);
      if (prop.nullable !== (column.is_nullable === "YES"))
        findings.push(
          `${table}.${prop.column}: ${prop.nullable ? "mapped as nullable, NOT NULL in the database" : "mapped as required, nullable in the database"}`,
        );
    }
    for (const column of have)
      if (!props.some((p) => p.column === column.column_name))
        findings.push(
          `${table}.${column.column_name}: in the database, and not mapped`,
        );
  }
  return findings;
}

needs("schema")(
  "every mapped table and column exists with its type and nullability, and every column of a mapped table is mapped",
  async () => {
    const { owner } = await db();
    const tables = await mapped();
    expect(tables.map((t) => t.table).sort()).toEqual([
      "inbox_messages",
      "message_failures",
      "outbox_messages",
      "wager_transactions",
      "wallet_ledger_entries",
      "wallets",
    ]);
    expect(await driftOf(owner, tables)).toEqual([]);
  },
);

// The negative controls change the database of this file and put it back, so the check is shown to see each kind of drift and to be quiet again.
const CONTROLS: [string, string, string, string][] = [
  [
    "a column added to a mapped table",
    "alter table wallets add column surprise text",
    "wallets.surprise: in the database, and not mapped",
    "alter table wallets drop column surprise",
  ],
  [
    "a mapped column dropped",
    "alter table wallets drop column updated_at",
    "wallets.updated_at: mapped, and not in the database",
    "alter table wallets add column updated_at timestamptz not null default now()",
  ],
  [
    "a column whose type changed",
    "alter table wallets alter column version type bigint",
    "wallets.version: mapped as int, in the database int8",
    "alter table wallets alter column version type integer",
  ],
  [
    "a column that became nullable",
    "alter table wallets alter column updated_at drop not null",
    "wallets.updated_at: mapped as required, nullable in the database",
    "alter table wallets alter column updated_at set not null",
  ],
];
for (const [name, damage, finding, repair] of CONTROLS) {
  needs("schema")(`negative control: ${name} is drift`, async () => {
    const { owner } = await db();
    const tables = await mapped();
    await owner.query(damage);
    try {
      expect(await driftOf(owner, tables)).toEqual([finding]);
    } finally {
      await owner.query(repair);
    }
    expect(await driftOf(owner, tables)).toEqual([]); // and quiet again
  });
}
