// What every spec of this folder runs on: the infrastructure, a database cloned from the migrations template, a queue set and a cluster of
// real app processes wired to them (the env contract of TEST-DESIGN section 3). It starts on first use, so a spec that is skipped for a
// missing capability costs nothing and needs no app.
import { afterAll, expect } from "bun:test";
import {
  ApiClient,
  type ApiResponse,
  type WalletView,
} from "../support/api-client";
import { APP_ROLE_PASSWORD, appUrl } from "../support/app-role";
import { money, type SubmitBody, uuid, wagerBody } from "../support/builders";
import {
  assertEntryExists,
  type Cluster,
  startCluster,
} from "../support/cluster";
import {
  TEST_ADMIN_URL,
  TEST_PG_PORT,
  TEST_SQS_PORT,
  waitForInfra,
} from "../support/compose-wait";
import { registerWallet } from "../support/invariants";
import type { SqlClient } from "../support/sql";
import {
  createQueues,
  deleteQueues,
  type QueueSet,
} from "../support/sqs-harness";
import {
  createSuiteDatabase,
  type MigrationRunner,
  type SuiteDatabase,
} from "../support/suite-database";
import { startTcpProxy, type TcpProxy } from "../support/tcp-proxy";
import { startTcpProxyProcess } from "../support/tcp-proxy-process";

// What the app plans must provide; these three constants are the only place that knows.
export const APP_ENTRY = "src/main.ts";
export const MIGRATIONS_DIR = "src/database/migrations"; // its files name the template
export const MIGRATE_SCRIPT = "src/database/migrate.ts"; // `bun <script> up`, with DATABASE_URL in the env

// Short waits, so a spec does not sit through production timings; a spec that needs others passes env.
export const FAST_TIMINGS = {
  OUTBOX_POLL_MS: "100",
  PENDING_POLL_MS: "200",
  SQS_LONG_POLL_S: "1",
  SQS_VISIBILITY_TIMEOUT_S: "5",
};

// The template is built by the app's own migrator.
// shortcut: the template hash covers the migration files only, so a fix in the migrator alone keeps a stale template until infra:down.
export function appMigrator(
  script = MIGRATE_SCRIPT,
  extraEnv: Record<string, string> = {},
): MigrationRunner {
  return async (databaseUrl) => {
    const proc = Bun.spawn([process.execPath, script, "up"], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        APP_DB_PASSWORD: APP_ROLE_PASSWORD,
        ...extraEnv,
        DATABASE_URL: databaseUrl,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0)
      throw new Error(
        `migrations failed (${script} up exited ${code}):\n${out}${err}`,
      );
  };
}

export interface SuiteOptions {
  instances?: number;
  env?: Record<string, string>;
  rolesPerInstance?: string[][];
  entry?: string;
  migrationsDir?: string;
  migrate?: MigrationRunner;
  // TCP proxies between the app and Postgres and between the app and SQS, for the specs that cut them. 'process' puts each in a process of
  // its own: under a load made by this process, proxies inside it would make the system wait for the event loop that makes the load.
  proxies?: boolean | "process";
}
export interface Suite {
  apis: ApiClient[];
  sql: SqlClient;
  db: SuiteDatabase;
  queues: QueueSet;
  cluster: Cluster;
  proxies?: { pg: TcpProxy; sqs: TcpProxy };
  entry: string; // with env: what a spec needs to start another instance of the same app on the same database and queues
  env: Record<string, string>;
  stop(): Promise<void>;
}

const sqlOf = new WeakMap<ApiClient, SqlClient>(); // the database each api client belongs to: openWallet registers its wallets there

export async function bootSuite(o: SuiteOptions = {}): Promise<Suite> {
  const entry = o.entry ?? APP_ENTRY;
  await assertEntryExists(entry); // before anything is created
  await waitForInfra();
  const undo: (() => Promise<unknown>)[] = [];
  const owned: ApiClient[] = [];
  const unwind = async (swallow: boolean) => {
    for (const api of owned.splice(0)) sqlOf.delete(api);
    for (const step of undo.splice(0).reverse())
      await (swallow ? step().catch(() => undefined) : step());
  };
  try {
    const migrationsDir = o.migrationsDir ?? MIGRATIONS_DIR;
    const runtimeRole = migrationsDir === MIGRATIONS_DIR;
    const db = await createSuiteDatabase({
      adminUrl: TEST_ADMIN_URL,
      migrationsDir,
      runMigrations: o.migrate ?? appMigrator(),
    });
    undo.push(() => db.drop());
    const queues = await createQueues(`s-${uuid().slice(-12)}`);
    undo.unshift(() => deleteQueues(queues)); // the last thing undone: if the emulator refuses, the processes and the database are already gone
    // The spec's own handles (db, queues) stay direct; what the app is given goes through the proxies, when there are any.
    let proxies: Suite["proxies"];
    if (o.proxies) {
      const start =
        o.proxies === "process" ? startTcpProxyProcess : startTcpProxy;
      proxies = {
        pg: await start({ host: "127.0.0.1", port: TEST_PG_PORT }),
        sqs: await start({ host: "127.0.0.1", port: TEST_SQS_PORT }),
      };
      const { pg, sqs } = proxies;
      undo.push(() => Promise.all([pg.close(), sqs.close()]));
    }
    const via = (url: string, proxy?: TcpProxy) => {
      if (!proxy) return url;
      const u = new URL(url);
      u.port = String(proxy.port);
      return u.toString();
    };
    const env = {
      // the app runs as the runtime role whenever the suite uses its own migrations: a missing grant must fail a spec, not a deployment
      DATABASE_URL: via(runtimeRole ? appUrl(db.url) : db.url, proxies?.pg),
      AWS_ENDPOINT_URL: `http://127.0.0.1:${proxies?.sqs.port ?? TEST_SQS_PORT}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      SQS_COMMAND_QUEUE_URL: via(queues.commands, proxies?.sqs),
      SQS_DLQ_URL: via(queues.dlq, proxies?.sqs),
      SQS_EVENTS_QUEUE_URL: via(queues.events, proxies?.sqs),
      FAULT_INJECTION: "",
      ...FAST_TIMINGS,
      ...o.env,
    };
    const cluster = await startCluster({
      n: o.instances ?? 3,
      entry,
      env,
      rolesPerInstance: o.rolesPerInstance,
      proxyPorts: proxies && [proxies.pg.port, proxies.sqs.port],
    });
    undo.push(() => cluster.stopAll());
    const apis = cluster.instances.map((i) => new ApiClient(i.baseUrl));
    for (const api of apis) {
      sqlOf.set(api, db.sql);
      owned.push(api);
    }
    return {
      apis,
      sql: db.sql,
      db,
      queues,
      cluster,
      proxies,
      entry,
      env,
      stop: () => unwind(false),
    };
  } catch (error) {
    await unwind(true);
    throw error;
  }
}

// One suite per spec file, started by the first spec that runs and stopped at the end of the file.
export function useSuite(options: SuiteOptions = {}): () => Promise<Suite> {
  let booting: Promise<Suite> | undefined;
  afterAll(async () => {
    const suite = await booting?.catch(() => undefined);
    await suite?.stop();
  });
  return () => (booting ??= bootSuite(options));
}

// Creates the wallet through the API and registers it: the preload checks its invariants when the spec ends.
export async function openWallet(
  api: ApiClient,
  balance: string,
): Promise<WalletView> {
  const sql = sqlOf.get(api);
  if (!sql)
    throw new Error(
      "openWallet needs the api of a running suite: call it from a spec, with an api from await suite()",
    );
  const wallet = await api.createWallet({
    playerId: uuid(),
    initialBalance: money(balance),
  });
  registerWallet(sql, wallet.id);
  return wallet;
}

export const bet = (
  w: WalletView,
  amount: string,
  externalId: string,
): SubmitBody => wagerBody({ wallet: w, kind: "BET", amount, externalId });

// A provider under overload. A burst larger than the admission queue of an instance is refused in part, by design (ADR 0012): the 503
// SERVICE_BUSY is asked again with the same key, at the next instance, until the request is taken. Any other answer comes back as it is, so
// the spec still sees every effect, and a request that was refused and applied all the same would come back as a replay and fail it.
export async function submitThroughOverload(
  apis: ApiClient[],
  first: number,
  body: SubmitBody,
  pauseMs = 50,
): Promise<ApiResponse> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await apis[(first + attempt) % apis.length]!.submit(body);
    if (response.status !== 503) return response;
    expect([
      response.body.errorCode,
      response.body.retryable,
      response.headers.get("retry-after"),
    ]).toEqual(["SERVICE_BUSY", true, "1"]);
    await Bun.sleep(pauseMs);
  }
  throw new Error("admission never recovered for the same request");
}
export const refundOf = (b: SubmitBody): SubmitBody => ({
  ...b,
  kind: "REFUND",
  externalTransactionId: `${b.externalTransactionId}-refund`,
  referenceExternalTransactionId: b.externalTransactionId,
});
export const rollbackOf = (b: SubmitBody): SubmitBody => ({
  ...b,
  kind: "ROLLBACK",
  externalTransactionId: `${b.externalTransactionId}-rollback`,
  referenceExternalTransactionId: b.externalTransactionId,
});
