import { expect, test } from 'bun:test';
import { TEST_PG_PORT, waitForPg } from '../support/compose-wait';
import { assertConnectedToTestDatabase, EnvGuardError } from '../support/env-guard';
import { connectSql } from '../support/sql';

const adminUrl = (database = 'postgres') => `postgres://postgres:postgres@127.0.0.1:${TEST_PG_PORT}/${database}`;

test('connectSql runs parameterised queries and returns the rows', async () => {
  await waitForPg();
  const sql = connectSql(adminUrl());
  try {
    expect(await sql.query<{ n: number }>('select $1::int + 1 as n', [41])).toEqual([{ n: 42 }]);
  } finally {
    await sql.close();
  }
});

test('close() ends the pool', async () => {
  await waitForPg();
  const sql = connectSql(adminUrl());
  await sql.query('select 1');
  await sql.close();
  await expect(sql.query('select 1')).rejects.toThrow();
});

test('assertConnectedToTestDatabase compares against the real current_database()', async () => {
  await waitForPg();
  const sql = connectSql(adminUrl());
  try {
    await assertConnectedToTestDatabase(sql, 'postgres');
    await expect(assertConnectedToTestDatabase(sql, 'wagering_test_x')).rejects.toThrow(EnvGuardError);
  } finally {
    await sql.close();
  }
});
