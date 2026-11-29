import { Pool } from 'pg';

export interface SqlClient {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export function connectSql(url: string): SqlClient {
  const pool = new Pool({ connectionString: url, max: 5 });
  return { query: async (text, params) => (await pool.query(text, params)).rows, close: () => pool.end() };
}
