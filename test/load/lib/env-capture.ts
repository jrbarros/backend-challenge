// What the report says about where the numbers came from: the machine, the versions, how Postgres was told to treat durability, which commit.
import { arch, cpus, release, totalmem, type as osType } from "node:os";
import type { SqlClient } from "../../support/sql";

export interface EnvironmentInfo {
  cpu: { model: string; cores: number };
  memoryGb: number;
  os: string;
  bun: string;
  docker: string;
  postgres: {
    version: string;
    fsync: string;
    synchronousCommit: string;
    sharedBuffers: string;
    maxConnections: string;
  };
  instances: number;
  git: { sha: string; dirty: boolean };
  extra: Record<string, string>;
}

export async function runCommand(cmd: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : undefined;
  } catch {
    return undefined; // the command is not there
  }
}

// A line of `git status --porcelain` that can change what is measured. A document cannot (the report itself is one, and it is written before it
// is committed): a path under docs/ or a Markdown file, and a rename only when both of its ends are documents.
const isDocument = (path: string) =>
  path.startsWith("docs/") || path.endsWith(".md");
export const changesTheRun = (line: string) =>
  line.trim() !== "" && !line.slice(3).split(" -> ").every(isDocument);

export interface Known {
  gitSha?: string;
  gitDirty?: boolean;
  docker?: string;
}
// What `scripts/load-containers.ts` passes on to the container that makes the load: read on the machine that has the repository and Docker.
export function knownFromEnv(env: Record<string, string | undefined>): Known {
  const known: Known = {};
  if (env.LOAD_GIT_SHA) known.gitSha = env.LOAD_GIT_SHA;
  if (env.LOAD_GIT_DIRTY) known.gitDirty = env.LOAD_GIT_DIRTY === "true";
  if (env.LOAD_DOCKER_VERSION) known.docker = env.LOAD_DOCKER_VERSION;
  return known;
}

export async function captureEnvironment(o: {
  sql: SqlClient;
  instances: number;
  extra?: Record<string, string>;
  run?: (cmd: string[]) => Promise<string | undefined>; // the commands it runs: a test gives it its own
  known?: Known; // what the starter of the run already knows, and this machine cannot say (a container has no git and no docker command)
}): Promise<EnvironmentInfo> {
  const run = o.run ?? runCommand;
  const known = o.known ?? {};
  const [pg] = await o.sql.query<{
    version: string;
    fsync: string;
    sc: string;
    sb: string;
    mc: string;
  }>(
    `select version() as version, current_setting('fsync') as fsync, current_setting('synchronous_commit') as sc,
            current_setting('shared_buffers') as sb, current_setting('max_connections') as mc`,
  );
  const sha = known.gitSha ?? (await run(["git", "rev-parse", "HEAD"]))?.trim();
  const dirty =
    known.gitDirty ??
    (await run(["git", "status", "--porcelain"]))
      ?.split("\n")
      .some(changesTheRun) ??
    false;
  return {
    cpu: { model: cpus()[0]?.model ?? "unknown", cores: cpus().length },
    memoryGb: Math.round((totalmem() / 1024 ** 3) * 100) / 100,
    os: `${osType()} ${release()} ${arch()}`,
    bun: Bun.version,
    docker:
      known.docker ??
      (await run(["docker", "--version"]))?.trim() ??
      "unavailable",
    postgres: {
      version: pg!.version,
      fsync: pg!.fsync,
      synchronousCommit: pg!.sc,
      sharedBuffers: pg!.sb,
      maxConnections: pg!.mc,
    },
    instances: o.instances,
    git: { sha: sha || "unknown", dirty },
    extra: o.extra ?? {},
  };
}
