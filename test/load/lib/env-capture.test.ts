import { afterAll, beforeAll, expect, test } from 'bun:test';
import { arch, cpus, release, totalmem, type as osType } from 'node:os';
import { connectSql, type SqlClient } from '../../support/sql';
import { TEST_ADMIN_URL, waitForPg } from '../../support/compose-wait';
import { captureEnvironment, runCommand } from './env-capture';

let sql: SqlClient;
beforeAll(async () => {
  await waitForPg();
  sql = connectSql(TEST_ADMIN_URL);
});
afterAll(() => sql.close());

const show = async (name: string) => (await sql.query<{ v: string }>(`select current_setting($1) as v`, [name]))[0]!.v;

test('captureEnvironment reports fsync and synchronous_commit', async () => {
  const info = await captureEnvironment({ sql, instances: 3 });
  expect(info.postgres.fsync).toBe(await show('fsync'));
  expect(info.postgres.synchronousCommit).toBe(await show('synchronous_commit'));
  expect(info.postgres.sharedBuffers).toBe(await show('shared_buffers'));
  expect(info.postgres.maxConnections).toBe(await show('max_connections'));
  expect(info.postgres.version).toMatch(/^PostgreSQL 16/);
  expect(info.postgres.fsync).toBe('off'); // the compose stack of the tests: the report must not hide it
});

test('captureEnvironment reports the machine and the run', async () => {
  const info = await captureEnvironment({ sql, instances: 3, extra: { profile: 'smoke', pool: '10' } });
  expect(info.cpu.cores).toBe(cpus().length);
  expect(info.cpu.model).toBe(cpus()[0]!.model);
  expect(info.memoryGb).toBeCloseTo(totalmem() / 1024 ** 3, 1);
  expect(info.os).toBe(`${osType()} ${release()} ${arch()}`);
  expect(info.bun).toBe(Bun.version);
  expect(info.instances).toBe(3);
  expect(info.extra).toEqual({ profile: 'smoke', pool: '10' });
  expect(info.git.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(typeof info.git.dirty).toBe('boolean');
});

test('commands that give an answer are read, and commands that do not are said to be missing instead of failing the run', async () => {
  const answers: Record<string, string | undefined> = {
    'docker --version': 'Docker version 27.1.1, build 6312585\n',
    'git rev-parse HEAD': 'a'.repeat(40) + '\n',
    'git status --porcelain': ' M src/x.ts\n',
  };
  const asked: string[] = [];
  const run = async (cmd: string[]) => (asked.push(cmd.join(' ')), answers[cmd.join(' ')]);
  const info = await captureEnvironment({ sql, instances: 1, run });
  expect(info.docker).toBe('Docker version 27.1.1, build 6312585');
  expect(info.git).toEqual({ sha: 'a'.repeat(40), dirty: true });
  expect(asked).toEqual(expect.arrayContaining(['docker --version', 'git rev-parse HEAD', 'git status --porcelain']));

  const nothing = await captureEnvironment({ sql, instances: 1, run: async () => undefined });
  expect([nothing.docker, nothing.git.sha, nothing.git.dirty]).toEqual(['unavailable', 'unknown', false]);
  const empty = await captureEnvironment({ sql, instances: 1, run: async (cmd) => (cmd.join(' ') === 'git rev-parse HEAD' ? '\n' : undefined) });
  expect(empty.git.sha).toBe('unknown'); // a git that printed nothing
  const clean = await captureEnvironment({ sql, instances: 1, run: async (cmd) => (cmd.join(' ') === 'git status --porcelain' ? '' : answers[cmd.join(' ')]) });
  expect(clean.git.dirty).toBe(false);
});

test('the real commands run: a Docker that is installed is named', async () => {
  const info = await captureEnvironment({ sql, instances: 1 });
  expect(info.docker).toMatch(/^Docker version |^unavailable$/);
});

test('runCommand gives what the command printed, and nothing when it is not there or does not succeed', async () => {
  expect(await runCommand(['sh', '-c', 'echo hello'])).toBe('hello\n');
  expect(await runCommand(['sh', '-c', 'echo hello; exit 3'])).toBeUndefined();
  expect(await runCommand(['a-command-that-does-not-exist-anywhere'])).toBeUndefined();
});
