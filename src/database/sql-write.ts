import type { Tx } from "./database";
import { invariantViolation } from "./db-error";

// A parameterized INSERT/UPDATE without RETURNING or a trailing semicolon. Repositories own both its SQL and its affected-row contract.
export interface SqlWrite {
  sql: string;
  params: unknown[];
  description: string;
  expectedRows?: number;
}

function check(write: SqlWrite, touched: number): void {
  if (
    !Number.isInteger(touched) ||
    touched < 0 ||
    (write.expectedRows !== undefined && touched !== write.expectedRows)
  ) {
    throw invariantViolation(
      `${write.description} touched ${touched} rows${write.expectedRows === undefined ? "" : `; expected ${write.expectedRows}`}`,
    );
  }
}

export async function executeWrite(tx: Tx, write: SqlWrite): Promise<number> {
  const touched = await tx.execute(write.sql, write.params);
  check(write, touched);
  return touched;
}

// Only independent writes: disjoint target rows, and no read of another write's effects through its base table. PostgreSQL gives sibling
// data-modifying CTEs one snapshot and no execution order. Callers must already hold their locks and establish any immediate FK targets.
// A failed row-count contract throws inside the existing transaction, so none of these writes can commit on its own.
export async function executeIndependentWrites(
  tx: Tx,
  writes: readonly SqlWrite[],
): Promise<void> {
  if (writes.length === 0) return;
  const [counts] = await tx.query<Record<string, number>>(
    `with ${writes.map((w, i) => `write_${i} as (${w.sql} returning 1)`).join(", ")}
     select ${writes.map((_, i) => `(select count(*)::int from write_${i}) as n${i}`).join(", ")}`,
    writes.flatMap((w) => w.params),
  );
  for (let i = 0; i < writes.length; i++)
    check(writes[i]!, counts?.[`n${i}`] ?? -1);
}
