import { expect, test } from 'bun:test';
import { assertConnectedToTestDatabase, assertTestEnvironment, assertTestPostgresUrl, EnvGuardError } from './env-guard';
import type { SqlClient } from './sql';

type Env = Record<string, string | undefined>;
const okEnv: Env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:55432/wagering_test_ab12cd34',
  AWS_ENDPOINT_URL: 'http://127.0.0.1:14566',
  SQS_COMMAND_QUEUE_URL: 'http://127.0.0.1:14566/000000000000/commands.fifo',
};
const refused = (env: Env) => expect(() => assertTestEnvironment(env)).toThrow(EnvGuardError);
const messageOf = (env: Env) => {
  try { assertTestEnvironment(env); } catch (e) { return (e as Error).message; }
  return '';
};

test('guard accepts the test infrastructure', () => {
  expect(() => assertTestEnvironment(okEnv)).not.toThrow();
  expect(() => assertTestEnvironment({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:55432/wagering_test', AWS_ENDPOINT_URL: 'http://localhost:14566' })).not.toThrow();
  expect(() => assertTestEnvironment({ NODE_ENV: 'test' })).not.toThrow(); // nothing configured points anywhere
});

test.each([
  ['wrong host', 'postgres://u:p@db.example.com:55432/wagering_test_x'],
  ['wrong port', 'postgres://u:p@127.0.0.1:5432/wagering_test_x'],
  ['no port', 'postgres://u:p@127.0.0.1/wagering_test_x'],
  ['a host hidden in the userinfo', 'postgres://127.0.0.1:55432@db.example.com:5432/wagering_test_x'],
  ['more than one host', 'postgres://u:p@127.0.0.1:55432,db.example.com:5432/wagering_test_x'],
  ['a scheme that is not postgres', 'mysql://u:p@127.0.0.1:55432/wagering_test_x'],
  ['something that is not a URL', 'not a url'],
  ['wrong database', 'postgres://u:p@127.0.0.1:55432/postgres'],
  ['a name that only ends like the test name', 'postgres://u:p@127.0.0.1:55432/xwagering_test'],
  ['a name that continues after the test name', 'postgres://u:p@127.0.0.1:55432/wagering_test_x_prod'],
  ['an empty suffix', 'postgres://u:p@127.0.0.1:55432/wagering_test_'],
  ['no database', 'postgres://u:p@127.0.0.1:55432'],
])('guard refuses DATABASE_URL: %s', (_n, url) => refused({ NODE_ENV: 'test', DATABASE_URL: url }));

test.each(['host', 'hostaddr', 'port', 'dbname', 'database'])('guard refuses a DATABASE_URL query that overrides %s', (key) =>
  refused({ ...okEnv, DATABASE_URL: `${okEnv.DATABASE_URL}?${key}=x` }),
);

test.each(['AWS_ENDPOINT_URL', 'SQS_COMMAND_QUEUE_URL', 'SQS_DLQ_URL', 'SQS_EVENTS_QUEUE_URL'])('guard refuses %s on another port or host', (name) => {
  refused({ ...okEnv, [name]: 'http://127.0.0.1:4566/000000000000/q.fifo' });
  refused({ ...okEnv, [name]: 'https://sqs.us-east-1.amazonaws.com/000000000000/q.fifo' });
  refused({ ...okEnv, [name]: 'not a url' });
});

test.each(['production', 'development', '', undefined])('guard refuses NODE_ENV %p', (value) => refused({ ...okEnv, NODE_ENV: value }));

test('guard refuses MIKRO_ORM_* variables', () => {
  expect(() => assertTestEnvironment({ ...okEnv, MIKRO_ORM_CLIENT_URL: 'x' })).toThrow(/MIKRO_ORM_CLIENT_URL/);
  refused({ ...okEnv, MIKRO_ORM_DB_NAME: 'x' });
});

test('guard messages never echo the password', () => {
  for (const url of [
    'postgres://u:hunter2@db.example.com:55432/wagering_test_x',
    'postgres://u:hunter2@127.0.0.1:5432/wagering_test_x',
    'postgres://u:hunter2@127.0.0.1:55432/postgres',
    'mysql://u:hunter2@127.0.0.1:55432/wagering_test_x',
    'postgres://u:hunter2@[bad',
  ]) {
    const message = messageOf({ NODE_ENV: 'test', DATABASE_URL: url });
    expect(message).not.toBe('');
    expect(message).not.toContain('hunter2');
  }
});

// Fake of the one query the guard sends: it answers only to select current_database().
const fakeSql = (database: string): SqlClient => ({
  query: async (text: string) => (/select current_database\(\)/i.test(text) ? [{ current_database: database }] : []) as never,
  close: async () => {},
});

test('assertConnectedToTestDatabase passes when current_database() is the expected name', async () => {
  await assertConnectedToTestDatabase(fakeSql('wagering_test_a'), 'wagering_test_a');
});

test('assertConnectedToTestDatabase refuses another database and names both', async () => {
  const failure = assertConnectedToTestDatabase(fakeSql('postgres'), 'wagering_test_a');
  await expect(failure).rejects.toThrow(EnvGuardError);
  await expect(failure).rejects.toThrow(/"postgres".*"wagering_test_a"/);
});

test('assertTestPostgresUrl accepts the test server with any database, as the admin URL needs', () => {
  expect(assertTestPostgresUrl('adminUrl', 'postgres://postgres:postgres@127.0.0.1:55432/postgres').pathname).toBe('/postgres');
  expect(assertTestPostgresUrl('adminUrl', 'postgresql://u:p@localhost:55432/anything').hostname).toBe('localhost');
});

test.each([
  ['the wrong port', 'postgres://postgres:postgres@127.0.0.1:5432/postgres'],
  ['the wrong host', 'postgres://postgres:postgres@db.example.com:55432/postgres'],
  ['a host override in the query', 'postgres://postgres:postgres@127.0.0.1:55432/postgres?host=db.example.com'],
  ['something that is not a URL', 'nope'],
])('assertTestPostgresUrl refuses %s and names the variable', (_n, url) => {
  expect(() => assertTestPostgresUrl('adminUrl', url)).toThrow(EnvGuardError);
  expect(() => assertTestPostgresUrl('adminUrl', url)).toThrow(/adminUrl/);
});
