import { Client, Pool } from "pg";

export interface SqlClient {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  close(): Promise<void>;
}

export function connectSql(url: string): SqlClient {
  const pool = new Pool({ connectionString: url, max: 5 });
  return {
    query: async (text, params) => (await pool.query(text, params)).rows,
    close: () => pool.end(),
  };
}

// Holds FOR NO KEY UPDATE on one row, from a connection of its own, until release(): the lock the app takes on a wallet.
export async function holdRowLock(
  url: string,
  table: string,
  id: string,
): Promise<{ release(): Promise<void> }> {
  if (!/^[a-z_][a-z0-9_]*$/.test(table))
    throw new Error(`holdRowLock: "${table}" is not a plain table name`);
  const client = new Client({
    connectionString: url,
    application_name: "holdRowLock",
  });
  client.on("error", () => {}); // a drop WITH (FORCE) kills this connection; release() reports it
  await client.connect();
  try {
    await client.query("begin");
    const { rowCount } = await client.query(
      `select 1 from ${table} where id = $1 for no key update`,
      [id],
    );
    if (!rowCount)
      throw new Error(`holdRowLock: no row with id ${id} in ${table}`);
  } catch (error) {
    await client.end();
    throw error;
  }
  // rollback first: ending the connection alone frees the lock only after the socket is closed
  let released: Promise<void> | undefined;
  return {
    release: () =>
      (released ??= client.query("rollback").then(() => client.end())),
  };
}
