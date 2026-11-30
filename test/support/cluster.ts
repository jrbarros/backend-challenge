// A cluster of real app processes, the way the app runs in production: one Bun process per instance, each with its own pid and port.
import type { Subprocess } from "bun";
import { assertTestEnvironment } from "./env-guard";
import { pollUntil } from "./poll";

export interface Instance {
  id: string;
  port: number;
  baseUrl: string;
  pid: number; // follows restarts
  kill(
    signal?: "SIGTERM" | "SIGKILL",
  ): Promise<{ exitCode: number | null; signalCode: string | null }>;
  restart(): Promise<void>;
  exited(): Promise<{
    exitCode: number | null;
    signalCode: string | null;
  }> | null; // null while the process lives
  logs(): string;
}
export interface Cluster {
  instances: Instance[];
  stopAll(): Promise<void>;
  assertDistinctProcesses(): void; // call it as a method: it reads this.instances
}
export interface ClusterOptions {
  n: number;
  entry: string;
  env: Record<string, string>;
  rolesPerInstance?: string[][];
  bootTimeoutMs?: number;
  ports?: number[]; // one per instance; by default free ports are picked
  proxyPorts?: number[]; // ports of TCP proxies the app is pointed at: the env guard accepts them
  stopGraceMs?: number; // SIGTERM to SIGKILL
}

const ALL_ROLES = ["http", "consumer", "publisher", "worker"];
const PASS_THROUGH = ["PATH", "HOME", "TMPDIR"]; // the rest of the test process's env stays out of the app
const LOG_LIMIT = 64 * 1024;

type Proc = Subprocess<"ignore", "pipe", "pipe">;
interface State {
  id: string;
  port: number;
  env: Record<string, string>;
  log: string;
  proc: Proc;
  pumps: Promise<unknown>;
}

// shortcut: a port can be taken between this and the spawn; the identity check in waitReady catches that.
async function freePorts(n: number): Promise<number[]> {
  const probes = Array.from({ length: n }, () =>
    Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }),
  );
  const ports = probes.map((probe) => probe.port);
  for (const probe of probes) probe.stop(true);
  return ports;
}

export async function assertEntryExists(entry: string): Promise<void> {
  if (!(await Bun.file(entry).exists()))
    throw new Error(`cannot spawn the app: ${entry} not found`);
}

export async function startCluster(opts: ClusterOptions): Promise<Cluster> {
  const { n, entry, bootTimeoutMs = 30_000, stopGraceMs = 5_000 } = opts;
  if (opts.ports && opts.ports.length !== n)
    throw new Error(
      `ports must have one entry per instance (got ${opts.ports.length} for ${n})`,
    );
  await assertEntryExists(entry);
  const ports = opts.ports ?? (await freePorts(n));

  const passed = Object.fromEntries(
    PASS_THROUGH.filter((k) => process.env[k] !== undefined).map((k) => [
      k,
      process.env[k]!,
    ]),
  );
  const envOf = (index: number): Record<string, string> => ({
    ...passed,
    NODE_ENV: "test",
    ...opts.env,
    INSTANCE_ID: `instance-${index + 1}`, // the caller does not set the identity
    PORT: String(ports[index]),
    APP_ROLES: (opts.rolesPerInstance?.[index] ?? ALL_ROLES).join(","),
  });
  assertTestEnvironment(envOf(0), { proxyPorts: opts.proxyPorts });

  const isDead = (proc: Proc) =>
    proc.exitCode !== null || proc.signalCode !== null;
  const exitInfo = (s: State) => ({
    exitCode: s.proc.exitCode,
    signalCode: s.proc.signalCode === null ? null : String(s.proc.signalCode),
  });

  const pump = async (s: State, stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream)
      s.log = (s.log + decoder.decode(chunk, { stream: true })).slice(
        -LOG_LIMIT,
      );
  };
  const spawn = (s: State): void => {
    s.proc = Bun.spawn([process.execPath, entry], {
      env: s.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    s.pumps = Promise.all([pump(s, s.proc.stdout), pump(s, s.proc.stderr)]);
  };

  // SIGTERM, then SIGKILL when the process is still there after the grace.
  const terminate = async (s: State): Promise<void> => {
    if (isDead(s.proc)) return;
    s.proc.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gone = await Promise.race([
      s.proc.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), stopGraceMs);
      }),
    ]);
    clearTimeout(timer);
    if (!gone) {
      s.proc.kill("SIGKILL");
      await s.proc.exited;
    }
  };

  // Ready means /health/live answers with this instance's id AND this child's pid: another process on the port does not count.
  const waitReady = async (s: State): Promise<void> => {
    const { proc } = s;
    let seen = `no answer on port ${s.port}`;
    let outcome: string;
    try {
      outcome = await pollUntil(
        async () => {
          if (isDead(proc)) return "exited";
          const res = await fetch(`http://127.0.0.1:${s.port}/health/live`, {
            signal: AbortSignal.timeout(500),
          });
          if (!res.ok) {
            seen = `answered status ${res.status}`;
            return false;
          }
          const body = (await res.json()) as {
            instanceId?: unknown;
            pid?: unknown;
          };
          if (body.instanceId === s.id && body.pid === proc.pid) return "ready";
          seen = `answered instanceId "${body.instanceId}", pid=${body.pid}`;
          return false;
        },
        {
          timeoutMs: bootTimeoutMs,
          intervalMs: 50,
          description: `${s.id} to be ready`,
        },
      );
    } catch {
      outcome = "timeout";
    }
    if (outcome === "ready") return;
    await Promise.race([s.pumps, Bun.sleep(500)]); // let the last output arrive
    const why =
      outcome === "exited"
        ? `${s.id} exited (code ${proc.exitCode}, signal ${proc.signalCode}) before it was ready`
        : `${s.id} did not become ready within ${bootTimeoutMs} ms: ${seen} (expected instanceId "${s.id}", expected pid=${proc.pid})`;
    throw new Error(`${why}\n--- logs of ${s.id} ---\n${s.log}`);
  };

  const states: State[] = [];
  try {
    for (let i = 0; i < n; i++) {
      const s = {
        id: `instance-${i + 1}`,
        port: ports[i]!,
        env: envOf(i),
        log: "",
      } as State;
      spawn(s);
      states.push(s);
    }
    await Promise.all(states.map(waitReady));
  } catch (error) {
    for (const s of states) {
      if (!isDead(s.proc)) s.proc.kill("SIGKILL");
      await s.proc.exited;
    }
    throw error;
  }

  const instances: Instance[] = states.map((s) => ({
    id: s.id,
    port: s.port,
    baseUrl: `http://127.0.0.1:${s.port}`,
    get pid() {
      return s.proc.pid;
    },
    async kill(signal = "SIGTERM") {
      if (!isDead(s.proc)) s.proc.kill(signal);
      await s.proc.exited;
      return exitInfo(s);
    },
    async restart() {
      await terminate(s);
      s.log += "\n[cluster] restart\n";
      spawn(s);
      await waitReady(s);
    },
    exited: () => (isDead(s.proc) ? Promise.resolve(exitInfo(s)) : null),
    logs: () => s.log,
  }));

  const cluster: Cluster = {
    instances,
    stopAll: async () => {
      await Promise.all(states.map(terminate));
    },
    assertDistinctProcesses() {
      const shared = (what: string, values: unknown[]) => {
        if (new Set(values).size !== values.length)
          throw new Error(
            `cluster instances share ${what}: ${values.join(", ")}`,
          );
      };
      shared(
        "a pid",
        this.instances.map((i) => i.pid),
      );
      shared(
        "an instance id",
        this.instances.map((i) => i.id),
      );
      shared(
        "a port",
        this.instances.map((i) => i.port),
      );
      if (this.instances.some((i) => i.pid === process.pid))
        throw new Error("an instance runs inside the test process");
    },
  };
  return cluster;
}
