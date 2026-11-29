// What the report says about where the numbers came from: the machine, the versions, how Postgres was told to treat durability, which commit.
import { arch, cpus, release, totalmem, type as osType } from 'node:os';
import type { SqlClient } from '../../support/sql';

export interface EnvironmentInfo {
  cpu: { model: string; cores: number };
  memoryGb: number;
  os: string;
  bun: string;
  docker: string;
  postgres: { version: string; fsync: string; synchronousCommit: string; sharedBuffers: string; maxConnections: string };
  instances: number;
  git: { sha: string; dirty: boolean };
  extra: Record<string, string>;
}

export async function runCommand(cmd: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore' });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : undefined;
  } catch {
    return undefined; // the command is not there
  }
}

// A line of `git status --porcelain` that can change what is measured. A document cannot (the report itself is one, and it is written before it
// is committed): a path under docs/ or a Markdown file, and a rename only when both of its ends are documents.
const isDocument = (path: string) => path.startsWith('docs/') || path.endsWith('.md');
const changesTheRun = (line: string) => line.trim() !== '' && !line.slice(3).split(' -> ').every(isDocument);

export async function captureEnvironment(o: {
  sql: SqlClient;
  instances: number;
  extra?: Record<string, string>;
  run?: (cmd: string[]) => Promise<string | undefined>; // the commands it runs: a test gives it its own
}): Promise<EnvironmentInfo> {
  const run = o.run ?? runCommand;
  const [pg] = await o.sql.query<{ version: string; fsync: string; sc: string; sb: string; mc: string }>(
    `select version() as version, current_setting('fsync') as fsync, current_setting('synchronous_commit') as sc,
            current_setting('shared_buffers') as sb, current_setting('max_connections') as mc`,
  );
  const sha = (await run(['git', 'rev-parse', 'HEAD']))?.trim();
  const changes = await run(['git', 'status', '--porcelain']);
  return {
    cpu: { model: cpus()[0]?.model ?? 'unknown', cores: cpus().length },
    memoryGb: Math.round((totalmem() / 1024 ** 3) * 100) / 100,
    os: `${osType()} ${release()} ${arch()}`,
    bun: Bun.version,
    docker: (await run(['docker', '--version']))?.trim() ?? 'unavailable',
    postgres: { version: pg!.version, fsync: pg!.fsync, synchronousCommit: pg!.sc, sharedBuffers: pg!.sb, maxConnections: pg!.mc },
    instances: o.instances,
    git: { sha: sha || 'unknown', dirty: changes !== undefined && changes.split('\n').some(changesTheRun) },
    extra: o.extra ?? {},
  };
}
