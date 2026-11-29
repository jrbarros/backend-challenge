// The application as a process (plan 4, task 6): it boots by roles, answers liveness and readiness, survives Postgres being down at the start,
// refuses a configuration that is wrong, and stops on SIGTERM.
import { afterAll, expect } from 'bun:test';
import { type Cluster, startCluster } from '../../support/cluster';
import { needs } from '../../support/caps';
import { ApiClient } from '../../support/api-client';
import { pollUntil } from '../../support/poll';
import { startTcpProxy } from '../../support/tcp-proxy';
import { TEST_PG_PORT } from '../../support/compose-wait';
import { APP_ENTRY, bootSuite, type Suite } from '../../concurrency/_setup';

const suites: Suite[] = [];
const clusters: Cluster[] = [];
afterAll(async () => {
  for (const c of clusters) await c.stopAll();
  for (const s of suites) await s.stop();
});
const suite = async (o: Parameters<typeof bootSuite>[0] = {}) => {
  const s = await bootSuite({ instances: 1, ...o });
  suites.push(s);
  return s;
};
const spawnApp = async (env: Record<string, string>) => {
  const proc = Bun.spawn([process.execPath, APP_ENTRY], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' });
  const started = performance.now();
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { code, err, ms: performance.now() - started };
};

needs('health')('liveness answers with the instance and the pid of the process, and readiness says Postgres is up', async () => {
  const { apis, cluster } = await suite();
  const live = await apis[0]!.health('live');
  expect([live.status, live.body]).toEqual([200, { status: 'ok', instanceId: 'instance-1', pid: cluster.instances[0]!.pid }]);
  const ready = await apis[0]!.health('ready');
  expect([ready.status, ready.body.status, ready.body.checks.postgres]).toEqual([200, 'ok', 'up']);
});

needs('health')('an instance with no http role still answers its health: it is how it is found and how it is judged', async () => {
  const { apis } = await suite({ rolesPerInstance: [['publisher']] });
  expect((await apis[0]!.health('live')).status).toBe(200);
  expect((await apis[0]!.health('ready')).status).toBe(200);
});

needs('health')('the cluster runs the app as the runtime role, not as the owner of the schema', async () => {
  const { env } = await suite();
  expect(new URL(env.DATABASE_URL!).username).toBe('wagering_app'); // so a missing grant fails a spec and not a deployment
});

needs('health')('it boots with Postgres unreachable and stays alive: live 200, ready 503 with postgres down, then ready again by itself', async () => {
  const s = await suite();
  const proxy = await startTcpProxy({ host: '127.0.0.1', port: TEST_PG_PORT });
  proxy.setMode('drop');
  try {
    const url = new URL(s.env.DATABASE_URL!);
    url.port = String(proxy.port);
    const cluster = await startCluster({ n: 1, entry: s.entry, env: { ...s.env, DATABASE_URL: url.toString() }, proxyPorts: [proxy.port] });
    clusters.push(cluster);
    const api = new ApiClient(cluster.instances[0]!.baseUrl);
    expect((await api.health('live')).status).toBe(200);
    const down = await api.health('ready');
    expect([down.status, down.body.status, down.body.checks.postgres]).toEqual([503, 'degraded', 'down']);
    expect(cluster.instances[0]!.exited()).toBeNull();
    proxy.setMode('forward'); // Postgres comes back: nobody restarts the app
    await pollUntil(async () => (await api.health('ready')).status === 200, { timeoutMs: 15_000, intervalMs: 200, description: 'ready to come back by itself' });
  } finally {
    await proxy.close();
  }
});

needs('health')('a configuration that is wrong stops the boot with exit 1 and a message that names the variable', async () => {
  const { env } = await suite();
  const base = { ...env, NODE_ENV: 'test', PORT: '39999', INSTANCE_ID: 'bad-config' };
  const hook = await spawnApp({ ...base, NODE_ENV: 'production', FAULT_INJECTION: 'fail_before_commit' });
  expect([hook.code, hook.err.includes('FAULT_INJECTION'), hook.ms < 3_000]).toEqual([1, true, true]);
  const queues = await spawnApp({ ...base, SQS_EVENTS_QUEUE_URL: env.SQS_COMMAND_QUEUE_URL! });
  expect([queues.code, queues.err.includes('SQS_COMMAND_QUEUE_URL'), queues.err.includes('SQS_EVENTS_QUEUE_URL')]).toEqual([1, true, true]);
  const noDatabase = await spawnApp({ ...base, DATABASE_URL: '' });
  expect([noDatabase.code, noDatabase.err.includes('DATABASE_URL')]).toEqual([1, true]);
});

needs('health')('SIGTERM stops the process with exit 0 inside the grace', async () => {
  const { cluster } = await suite();
  const started = performance.now();
  expect(await cluster.instances[0]!.kill('SIGTERM')).toEqual({ exitCode: 0, signalCode: null });
  expect(performance.now() - started).toBeLessThan(5_000);
});

needs('health')('the correlation id of the request is echoed in the answer, and one is made when there is none', async () => {
  const { cluster } = await suite();
  const url = `${cluster.instances[0]!.baseUrl}/health/live`;
  expect((await fetch(url, { headers: { 'x-correlation-id': 'from-the-caller' } })).headers.get('x-correlation-id')).toBe('from-the-caller');
  expect((await fetch(url)).headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
});
