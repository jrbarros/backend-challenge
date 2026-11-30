import { afterEach, expect, test } from "bun:test";
import { EnvGuardError } from "./env-guard";
import { pollUntil } from "./poll";
import { startCluster, type Cluster, type Instance } from "./cluster";

const ECHO = new URL("./fixtures/echo-app.ts", import.meta.url).pathname;
const clusters: Cluster[] = [];
const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.stopAll();
  for (const server of servers.splice(0)) await server.stop(true);
});

async function start(
  opts: Partial<Parameters<typeof startCluster>[0]> = {},
): Promise<Cluster> {
  const cluster = await startCluster({ n: 1, entry: ECHO, env: {}, ...opts });
  clusters.push(cluster);
  return cluster;
}
const get = async (i: Instance, path: string) =>
  (await fetch(`${i.baseUrl}${path}`)).json() as Promise<Record<string, any>>;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: no such process
  }
};
// An impostor on a port: answers /health/live with the given identity, whatever it is asked.
function impostor(identity: { instanceId: string; pid: number }) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ status: "ok", ...identity }),
  });
  servers.push(server);
  return server;
}
const failureOf = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected startCluster to reject");
    },
    (error: Error) => error,
  );

test("starts 3 processes with distinct pids and instanceIds", async () => {
  const c = await start({ n: 3 });
  c.assertDistinctProcesses();
  expect(new Set(c.instances.map((i) => i.pid)).size).toBe(3);
  expect(c.instances.map((i) => i.id)).toEqual([
    "instance-1",
    "instance-2",
    "instance-3",
  ]);
  for (const i of c.instances) {
    expect(i.baseUrl).toBe(`http://127.0.0.1:${i.port}`);
    expect(await get(i, "/health/live")).toEqual({
      status: "ok",
      instanceId: i.id,
      pid: i.pid,
    });
  }
});

test("each process gets its identity, roles and env, and nothing from the test process", async () => {
  process.env.LEAK_ME = "from the test process";
  try {
    const c = await start({
      n: 2,
      env: {
        PROBE: "yes",
        INSTANCE_ID: "forced",
        PORT: "1",
        APP_ROLES: "none",
      }, // identity is not the caller's to set
      rolesPerInstance: [["http"], ["consumer", "worker"]],
    });
    const [a, b] = await Promise.all(c.instances.map((i) => get(i, "/env")));
    expect(a).toMatchObject({
      INSTANCE_ID: "instance-1",
      PORT: String(c.instances[0]!.port),
      APP_ROLES: "http",
      NODE_ENV: "test",
      PROBE: "yes",
    });
    expect(b).toMatchObject({
      INSTANCE_ID: "instance-2",
      APP_ROLES: "consumer,worker",
      PROBE: "yes",
    });
    expect(a!.LEAK_ME).toBeUndefined();
    expect(a!.PATH).toBeTruthy(); // what a process needs to run is passed on
  } finally {
    delete process.env.LEAK_ME;
  }
});

test("every role is on by default", async () => {
  const c = await start();
  expect((await get(c.instances[0]!, "/env")).APP_ROLES).toBe(
    "http,consumer,publisher,worker",
  );
});

test("boot fails when another process answers with a different instanceId, and no process is left", async () => {
  const other = impostor({ instanceId: "someone-else", pid: process.pid });
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "silent" },
      ports: [other.port!],
      bootTimeoutMs: 800,
    }),
  );
  expect(error.message).toContain(
    "instance-1 did not become ready within 800 ms",
  );
  expect(error.message).toContain('answered instanceId "someone-else"');
  const child = Number(/expected pid=(\d+)/.exec(error.message)?.[1]);
  expect(child).toBeGreaterThan(0);
  expect(alive(child)).toBe(false); // the failed boot cleaned up
});

test("boot fails when the instanceId matches but the pid is not the child", async () => {
  const other = impostor({ instanceId: "instance-1", pid: process.pid });
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "silent" },
      ports: [other.port!],
      bootTimeoutMs: 800,
    }),
  );
  expect(error.message).toContain(
    `answered instanceId "instance-1", pid=${process.pid}`,
  );
});

test("boot fails when the process answers with the right pid but another instanceId", async () => {
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "liar" },
      bootTimeoutMs: 800,
    }),
  );
  expect(error.message).toMatch(/answered instanceId "someone-else", pid=\d+/);
});

test("boot fails with the status when /health/live answers an error", async () => {
  const sick = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("down", { status: 503 }),
  });
  servers.push(sick);
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "silent" },
      ports: [sick.port!],
      bootTimeoutMs: 800,
    }),
  );
  expect(error.message).toContain("answered status 503");
});

test("a port that accepts the connection and never answers does not hang the boot", async () => {
  const mute = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  servers.push(mute);
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "silent" },
      ports: [mute.port],
      bootTimeoutMs: 1_200,
    }),
  );
  expect(error.message).toContain(
    "did not become ready within 1200 ms: no answer on port",
  );
});

test("boot fails at once, with the logs, when the process exits before it is ready", async () => {
  const started = performance.now();
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "crash" },
      bootTimeoutMs: 10_000,
    }),
  );
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(error.message).toContain(
    "instance-1 exited (code 3, signal null) before it was ready",
  );
  expect(error.message).toContain("echo-app instance-1"); // what the process printed
});

test("boot fails at once when the process is killed by a signal before it is ready", async () => {
  const started = performance.now();
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: { ECHO_MODE: "selfkill" },
      bootTimeoutMs: 10_000,
    }),
  );
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(error.message).toContain(
    "instance-1 exited (code null, signal SIGKILL) before it was ready",
  );
});

test("SIGKILL reports signalCode SIGKILL and restart brings a new pid on the same port", async () => {
  const c = await start();
  const [i] = c.instances as [Instance];
  const before = { pid: i.pid, port: i.port, id: i.id };
  expect(await i.kill("SIGKILL")).toEqual({
    exitCode: null,
    signalCode: "SIGKILL",
  });
  expect(await i.kill("SIGTERM")).toEqual({
    exitCode: null,
    signalCode: "SIGKILL",
  }); // already dead: same answer
  expect(alive(before.pid)).toBe(false);

  await i.restart();
  expect(i.logs()).toContain("[cluster] restart"); // one log across restarts, with a mark
  expect(i.pid).not.toBe(before.pid);
  expect([i.port, i.id]).toEqual([before.port, before.id]);
  expect(await get(i, "/health/live")).toEqual({
    status: "ok",
    instanceId: before.id,
    pid: i.pid,
  });
});

test("restart replaces a process that is still running", async () => {
  const c = await start();
  const [i] = c.instances as [Instance];
  const old = i.pid;
  await i.restart();
  expect(i.pid).not.toBe(old);
  expect(alive(old)).toBe(false);
  expect(await get(i, "/health/live")).toMatchObject({ pid: i.pid });
});

test("exited() is null while the process lives and resolves with how it died when it dies on its own", async () => {
  const c = await start({ n: 2 });
  const [a, b] = c.instances as [Instance, Instance];
  expect(a.exited()).toBeNull();
  await fetch(`${a.baseUrl}/exit?code=7`);
  expect(
    await pollUntil(() => a.exited(), {
      timeoutMs: 3_000,
      intervalMs: 10,
      description: "the instance to exit",
    }),
  ).toEqual({ exitCode: 7, signalCode: null });
  await fetch(`${b.baseUrl}/selfkill`).catch(() => undefined); // it dies before it answers
  expect(
    await pollUntil(() => b.exited(), {
      timeoutMs: 3_000,
      intervalMs: 10,
      description: "the instance to be killed",
    }),
  ).toEqual({ exitCode: null, signalCode: "SIGKILL" });
  await a.restart();
  expect(a.exited()).toBeNull(); // the new process is alive
});

test("SIGTERM on the fixture exits 0, and it is the default signal", async () => {
  const c = await start({ n: 2 });
  expect(await c.instances[0]!.kill("SIGTERM")).toEqual({
    exitCode: 0,
    signalCode: null,
  });
  expect(await c.instances[1]!.kill()).toEqual({
    exitCode: 0,
    signalCode: null,
  });
});

test("stopAll leaves no process behind", async () => {
  const c = await start({ n: 3 });
  const pids = c.instances.map((i) => i.pid);
  expect(pids.every(alive)).toBe(true);
  await c.stopAll();
  expect(pids.some(alive)).toBe(false);
  for (const i of c.instances) {
    await pollUntil(() => i.logs().includes("echo-app got SIGTERM"), {
      timeoutMs: 3_000,
      intervalMs: 10,
      description: "the SIGTERM to reach the process before anything harder",
    });
  }
});

test("stopAll sends SIGKILL to a process that ignores SIGTERM once the grace has passed", async () => {
  const c = await start({ env: { ECHO_MODE: "stubborn" }, stopGraceMs: 300 });
  const pid = c.instances[0]!.pid;
  const started = performance.now();
  await c.stopAll();
  const took = performance.now() - started;
  expect(took).toBeGreaterThanOrEqual(300);
  expect(took).toBeLessThan(3_000);
  expect(alive(pid)).toBe(false);
});

test("a missing entry file fails fast", async () => {
  await expect(
    startCluster({ n: 1, entry: "src/nope.ts", env: {} }),
  ).rejects.toThrow(/cannot spawn the app: src\/nope\.ts not found/);
});

test("logs() keeps only the last 64 KB of what the process printed", async () => {
  const c = await start({ env: { ECHO_MODE: "chatty" } });
  const i = c.instances[0]!;
  await pollUntil(() => i.logs().includes("LAST-LINE"), {
    timeoutMs: 3_000,
    intervalMs: 10,
    description: "the last line in the logs",
  });
  expect(i.logs().length).toBeLessThanOrEqual(64 * 1024);
  expect(i.logs()).not.toContain("line-0000"); // the head fell off the buffer
});

test("logs() holds stdout and stderr of the process", async () => {
  const [i] = (await start()).instances as [Instance];
  await pollUntil(() => i.logs().includes("stderr line"), {
    timeoutMs: 3_000,
    intervalMs: 10,
    description: "stderr in the logs",
  });
  expect(i.logs()).toContain(`echo-app instance-1 pid=${i.pid}`);
});

test("assertDistinctProcesses throws on a shared pid, id or port and on a process that is the test itself", async () => {
  const c = await start({ n: 2 });
  const [a, b] = c.instances.map((i) => ({
    id: i.id,
    port: i.port,
    pid: i.pid,
  })) as [Instance, Instance];
  const withInstances = (instances: unknown) => {
    c.instances = instances as Instance[];
    return () => c.assertDistinctProcesses();
  };
  const real = c.instances;
  expect(withInstances([a, { ...b, pid: a.pid }])).toThrow(/share a pid/);
  expect(withInstances([a, { ...b, id: a.id }])).toThrow(
    /share an instance id/,
  );
  expect(withInstances([a, { ...b, port: a.port }])).toThrow(/share a port/);
  expect(withInstances([a, { ...b, pid: process.pid }])).toThrow(
    /test process/,
  );
  expect(withInstances([a, b])).not.toThrow();
  c.instances = real;
});

test("ports pins one port per instance, and it must be one per instance", async () => {
  await expect(
    startCluster({ n: 2, entry: ECHO, env: {}, ports: [50123] }),
  ).rejects.toThrow(/ports must have one entry per instance \(got 1 for 2\)/);
});

test("the env guard checks what the app is given: a database outside the test stack is refused before anything starts", async () => {
  const error = await failureOf(
    startCluster({
      n: 1,
      entry: ECHO,
      env: {
        DATABASE_URL: "postgres://u:p@db.example.com:55432/wagering_test_x",
      },
    }),
  );
  expect(error).toBeInstanceOf(EnvGuardError);
});

test("a proxy in front of the stack is allowed when its port is named", async () => {
  const url =
    "postgres://postgres:postgres@127.0.0.1:60001/wagering_test_ab12cd34";
  await expect(
    startCluster({ n: 1, entry: ECHO, env: { DATABASE_URL: url } }),
  ).rejects.toBeInstanceOf(EnvGuardError);
  const c = await start({ env: { DATABASE_URL: url }, proxyPorts: [60001] });
  expect((await get(c.instances[0]!, "/env")).DATABASE_URL).toBe(url);
});
