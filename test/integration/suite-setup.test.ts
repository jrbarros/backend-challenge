import {
  GetQueueAttributesCommand,
  ListQueuesCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { expect, test } from "bun:test";
import { Client } from "pg";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_NAME, chaosOptions, CHAOS_TIMINGS } from "../chaos/_chaos";
import {
  appMigrator,
  bet,
  bootSuite,
  FAST_TIMINGS,
  openWallet,
  refundOf,
  rollbackOf,
  type SuiteOptions,
} from "../concurrency/_setup";
import { ApiClient } from "../support/api-client";
import { wagerBody } from "../support/builders";
import {
  TEST_ADMIN_URL,
  TEST_SQS_PORT,
  waitForPg,
} from "../support/compose-wait";
import {
  FIXTURE_MIGRATIONS,
  insertWallet,
} from "../support/fixtures/ledger-seed";
import { assertRegisteredWalletsConsistent } from "../support/invariants";
import { queueDepth } from "../support/sqs-harness";
import { connectSql } from "../support/sql";
import { sqlFilesRunner, templateName } from "../support/suite-database";

const ECHO = new URL("../support/fixtures/echo-app.ts", import.meta.url)
  .pathname;
const MIGRATE_PROBE = new URL(
  "../support/fixtures/migrate-probe.ts",
  import.meta.url,
).pathname;
const testDatabases = async () => {
  const admin = connectSql(TEST_ADMIN_URL);
  try {
    return (
      await admin.query<{ datname: string }>(
        "select datname from pg_database where datname like 'wagering\\_test\\_%' order by 1",
      )
    ).map((r) => r.datname);
  } finally {
    await admin.close();
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sqs = new SQSClient({
  region: "us-east-1",
  endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
const suiteQueues = async () =>
  (
    await sqs.send(
      new ListQueuesCommand({ QueueNamePrefix: "s-", MaxResults: 1000 }),
    )
  ).QueueUrls?.length ?? 0;
// the queues of one suite that the emulator still has: its three queues share a prefix of their own
const queuesOf = async (suite: { queues: { commands: string } }) =>
  (
    await sqs.send(
      new ListQueuesCommand({
        QueueNamePrefix: suite.queues.commands
          .split("/")
          .pop()!
          .replace(/-commands\.fifo$/, ""),
      }),
    )
  ).QueueUrls ?? [];

test("bootSuite starts a database, a queue set and three app processes wired to them, and stop() takes it all away", async () => {
  await waitForPg();
  const suite = await bootSuite({
    entry: ECHO,
    migrationsDir: FIXTURE_MIGRATIONS,
    migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
    env: { PROBE: "yes", OUTBOX_POLL_MS: "5" },
  });
  let stopped = false;
  try {
    expect(suite.apis).toHaveLength(3);
    expect(suite.entry).toBe(ECHO);
    expect(suite.env).toMatchObject({
      DATABASE_URL: suite.db.url,
      SQS_COMMAND_QUEUE_URL: suite.queues.commands,
      PROBE: "yes",
      OUTBOX_POLL_MS: "5",
    }); // what a spec needs to start another instance
    expect(suite.cluster.instances).toHaveLength(3);
    expect(await queuesOf(suite)).toHaveLength(3); // the listing sees them while the suite runs
    suite.cluster.assertDistinctProcesses();
    for (const [i, api] of suite.apis.entries())
      expect(await api.health("live")).toMatchObject({
        status: 200,
        body: { instanceId: `instance-${i + 1}` },
      });

    // the database is the suite's own, migrated
    expect(await suite.sql.query("select current_database() as name")).toEqual([
      { name: suite.db.name },
    ]);
    await suite.sql.query("select * from wallets");
    // the queues exist and are empty
    for (const url of [
      suite.queues.commands,
      suite.queues.dlq,
      suite.queues.events,
    ])
      expect(await queueDepth(url)).toEqual({
        visible: 0,
        inFlight: 0,
        delayed: 0,
      });

    // the app gets the contract of TEST-DESIGN section 3
    const env = (await (
      await fetch(`${suite.cluster.instances[0]!.baseUrl}/env`)
    ).json()) as Record<string, string>;
    expect(env).toMatchObject({
      NODE_ENV: "test",
      DATABASE_URL: suite.db.url,
      AWS_ENDPOINT_URL: "http://127.0.0.1:14566",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      SQS_COMMAND_QUEUE_URL: suite.queues.commands,
      SQS_DLQ_URL: suite.queues.dlq,
      SQS_EVENTS_QUEUE_URL: suite.queues.events,
      FAULT_INJECTION: "",
      PROBE: "yes",
      ...FAST_TIMINGS,
      OUTBOX_POLL_MS: "5", // the caller's env wins over the short waits
    });

    const pids = suite.cluster.instances.map((i) => i.pid);
    await suite.stop();
    stopped = true;
    expect(pids.some(alive)).toBe(false);
    expect(await testDatabases()).not.toContain(suite.db.name);
    expect(await queuesOf(suite)).toEqual([]); // the emulator keeps every queue and message in memory: what a suite leaves behind slows the next one
    await suite.stop(); // idempotent
  } finally {
    if (!stopped) await suite.stop();
  }
});

test("bootSuite runs the instances and the options the caller asked for", async () => {
  const suite = await bootSuite({
    entry: ECHO,
    migrationsDir: FIXTURE_MIGRATIONS,
    migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
    instances: 2,
    rolesPerInstance: [["http"], ["consumer"]],
  });
  try {
    expect(suite.apis).toHaveLength(2);
    const roles = await Promise.all(
      suite.cluster.instances.map(
        async (i) =>
          (
            (await (await fetch(`${i.baseUrl}/env`)).json()) as Record<
              string,
              string
            >
          ).APP_ROLES,
      ),
    );
    expect(roles).toEqual(["http", "consumer"]);
  } finally {
    await suite.stop();
  }
});

test("bootSuite refuses a missing app before it creates anything", async () => {
  await waitForPg();
  const [databases, queues] = [await testDatabases(), await suiteQueues()];
  await expect(
    bootSuite({
      entry: "src/nope.ts",
      migrationsDir: FIXTURE_MIGRATIONS,
      migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
    }),
  ).rejects.toThrow(/cannot spawn the app: src\/nope\.ts not found/);
  expect(await testDatabases()).toEqual(databases);
  expect(await suiteQueues()).toBe(queues); // not even a queue set
});

test("bootSuite takes back what it created when the cluster does not come up", async () => {
  await waitForPg();
  const [before, queues] = [await testDatabases(), await suiteQueues()];
  await expect(
    bootSuite({
      entry: ECHO,
      migrationsDir: FIXTURE_MIGRATIONS,
      migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
      env: { ECHO_MODE: "crash" },
    }),
  ).rejects.toThrow(/exited \(code 3/);
  expect(await testDatabases()).toEqual(before);
  expect(await suiteQueues()).toBe(queues);
});

test("appMigrator runs the app migrator on the database it is given, as NODE_ENV=test, and shows its output when it fails", async () => {
  await waitForPg();
  // bytes nobody used before, so the template is built now, by this migrator, and not taken from an earlier run
  const dir = mkdtempSync(join(tmpdir(), "wagering-migrations-"));
  writeFileSync(
    join(dir, "001-marker.sql"),
    `-- ${crypto.randomUUID()}\nselect 1;`,
  );
  const suite = await bootSuite({
    entry: ECHO,
    migrationsDir: dir,
    migrate: appMigrator(MIGRATE_PROBE),
    instances: 1,
  });
  try {
    expect(await suite.sql.query("select node_env from migrated")).toEqual([
      { node_env: "test" },
    ]);
  } finally {
    await suite.stop();
    const admin = connectSql(TEST_ADMIN_URL);
    await admin.query(
      `drop database if exists ${templateName(dir)} with (force)`,
    );
    await admin.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const failing = appMigrator(MIGRATE_PROBE, { PROBE_FAIL: "1" });
  await expect(failing(TEST_ADMIN_URL)).rejects.toThrow(
    /migrations failed \(.*migrate-probe\.ts up exited 1\):\s*migration failed on purpose/s,
  );
});

test("the short waits the specs run with are the ones the app plans were told about", () => {
  expect(FAST_TIMINGS).toEqual({
    OUTBOX_POLL_MS: "100",
    PENDING_POLL_MS: "200",
    SQS_LONG_POLL_S: "1",
    SQS_VISIBILITY_TIMEOUT_S: "5",
  });
});

const probe = new URL(
  "../support/fixtures/use-suite-probe.fixture.ts",
  import.meta.url,
).pathname;
test("useSuite boots once, on first use, and stops everything at the end of the file", async () => {
  await waitForPg();
  const child = Bun.spawnSync(
    [process.execPath, "test", "--timeout", "30000", probe],
    { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" },
  );
  const out = `${child.stdout.toString()}${child.stderr.toString()}`;
  expect(child.exitCode).toBe(0);
  const seen = JSON.parse(/^PROBE (.*)$/m.exec(out)![1]!) as {
    db: string;
    pids: number[];
    ports: number[];
    appName: string;
  };
  expect(seen.pids).toHaveLength(2);
  expect(seen.ports).toHaveLength(2); // useChaosSuite brings the proxies
  expect(seen.appName).toBe("wagering-app");
  for (const port of seen.ports)
    await expect(
      Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }),
    ).rejects.toThrow(); // and they went with the suite
  expect(seen.pids.some(alive)).toBe(false);
  expect(await testDatabases()).not.toContain(seen.db);
});

test("bet, refundOf and rollbackOf build the bodies the specs send", () => {
  const wallet = {
    id: "w-1",
    playerId: "p-1",
    balance: { amount: "1000.00", currency: "BRL" },
    version: 1,
  };
  const b = bet(wallet, "80.00", "tx-a");
  expect(b).toEqual(
    wagerBody({ wallet, kind: "BET", amount: "80.00", externalId: "tx-a" }),
  );
  for (const [make, kind, suffix] of [
    [refundOf, "REFUND", "refund"],
    [rollbackOf, "ROLLBACK", "rollback"],
  ] as const) {
    expect(make(b)).toEqual({
      ...b,
      kind,
      externalTransactionId: `tx-a-${suffix}`,
      referenceExternalTransactionId: "tx-a",
    });
  }
});

const fixtureSuite = (o: SuiteOptions = {}) =>
  bootSuite({
    entry: ECHO,
    migrationsDir: FIXTURE_MIGRATIONS,
    migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
    instances: 1,
    ...o,
  });

test("openWallet creates the wallet through the API of a suite and registers it on that suite, whichever was booted last", async () => {
  const a = await fixtureSuite();
  const b = await fixtureSuite(); // booted after A: a registry that follows "the last suite" would send A's wallets to B
  try {
    const seen: unknown[] = [];
    const walletId = await insertWallet(a.sql, { balance: "0.00", version: 1 }); // a wallet that exists in A's database, and only there
    a.apis[0]!.createWallet = async (body) => {
      seen.push(body);
      return {
        id: walletId,
        playerId: body.playerId,
        balance: body.initialBalance,
        version: 1,
      };
    };
    const wallet = await openWallet(a.apis[0]!, "1000.00");
    expect(seen).toEqual([
      {
        playerId: wallet.playerId,
        initialBalance: { amount: "1000.00", currency: "BRL" },
      },
    ]);
    expect(wallet.playerId).toMatch(/^[0-9a-f-]{36}$/);
    await assertRegisteredWalletsConsistent(); // registered on A, where it exists and is consistent

    b.apis[0]!.createWallet = async (body) => ({
      id: walletId,
      playerId: body.playerId,
      balance: body.initialBalance,
      version: 1,
    });
    await openWallet(b.apis[0]!, "1.00");
    await expect(assertRegisteredWalletsConsistent()).rejects.toThrow(
      new RegExp(`wallet-exists: wallet ${walletId}`),
    ); // registered on B, where it does not
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("openWallet refuses an api that belongs to no running suite", async () => {
  const suite = await fixtureSuite();
  const api = suite.apis[0]!;
  await suite.stop();
  await expect(openWallet(api, "1.00")).rejects.toThrow(
    /needs the api of a running suite/,
  );
  await expect(
    openWallet(new ApiClient("http://127.0.0.1:1"), "1.00"),
  ).rejects.toThrow(/needs the api of a running suite/);
});

const connectsTo = async (url: string) => {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    return (await client.query("select current_database() as name")).rows[0]
      .name as string;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => undefined);
  }
};

test("bootSuite without proxies talks to the infrastructure directly", async () => {
  const suite = await fixtureSuite();
  try {
    expect(suite.proxies).toBeUndefined();
    expect(suite.env.DATABASE_URL).toBe(suite.db.url);
  } finally {
    await suite.stop();
  }
});

test("bootSuite can put proxies between the app and Postgres and between the app and SQS, and the guard lets them through", async () => {
  const suite = await fixtureSuite({ proxies: true });
  let urls: string[] = [];
  try {
    const { pg, sqs } = suite.proxies!;
    expect(pg.port).not.toBe(sqs.port);
    // the app is given the proxies' ports and nothing else of the infrastructure
    expect(new URL(suite.env.DATABASE_URL!).port).toBe(String(pg.port));
    expect(new URL(suite.env.AWS_ENDPOINT_URL!).port).toBe(String(sqs.port));
    urls = [
      suite.env.SQS_COMMAND_QUEUE_URL!,
      suite.env.SQS_DLQ_URL!,
      suite.env.SQS_EVENTS_QUEUE_URL!,
    ];
    for (const url of urls) expect(new URL(url).port).toBe(String(sqs.port));
    expect(urls.map((u) => new URL(u).pathname)).toEqual(
      [suite.queues.commands, suite.queues.dlq, suite.queues.events].map(
        (u) => new URL(u).pathname,
      ),
    );
    expect(new URL(suite.env.DATABASE_URL!).pathname).toBe(
      new URL(suite.db.url).pathname,
    );
    // and they work, in both modes
    expect(await connectsTo(suite.env.DATABASE_URL!)).toBe(suite.db.name);
    // SQS the way the app reaches it: a client whose endpoint is the one it was given (the SDK takes that over the host of a queue url)
    const appSqs = new SQSClient({
      region: "us-east-1",
      endpoint: suite.env.AWS_ENDPOINT_URL,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    const attributes = () =>
      appSqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: urls[0]!,
          AttributeNames: ["ApproximateNumberOfMessages"],
        }),
      );
    expect((await attributes()).Attributes?.ApproximateNumberOfMessages).toBe(
      "0",
    );
    sqs.setMode("drop");
    await expect(attributes()).rejects.toThrow();
    sqs.setMode("forward");
    expect((await attributes()).Attributes?.ApproximateNumberOfMessages).toBe(
      "0",
    );
    pg.setMode("drop");
    expect(await connectsTo(suite.env.DATABASE_URL!)).toBeUndefined();
    expect(await connectsTo(suite.db.url)).toBe(suite.db.name); // the database itself never went away
    pg.setMode("forward");
    expect(await connectsTo(suite.env.DATABASE_URL!)).toBe(suite.db.name);
    const portOfSqs = sqs.port;
    await suite.stop();
    await expect(
      Bun.connect({
        hostname: "127.0.0.1",
        port: portOfSqs,
        socket: { data() {} },
      }),
    ).rejects.toThrow(); // the proxies went with the suite
  } finally {
    await suite.stop();
  }
});

test("chaosOptions puts the proxies on and tunes the times of the outage specs, and the caller can change both", () => {
  expect(CHAOS_TIMINGS).toEqual({
    STATEMENT_TIMEOUT_MS: "2000",
    HANDLER_TIMEOUT_MS: "3000",
    BREAKER_COOLDOWN_MIN_MS: "200",
    BREAKER_COOLDOWN_MAX_MS: "800",
    SQS_VISIBILITY_TIMEOUT_S: "5",
    RECOVERY_GRACE_MS: "3000",
  });
  expect(APP_NAME).toBe("wagering-app");
  expect(chaosOptions()).toEqual({
    proxies: true,
    env: { ...CHAOS_TIMINGS, PGAPPNAME: "wagering-app" },
  });
  expect(
    chaosOptions({
      instances: 1,
      env: { DB_POOL_MAX: "2", HANDLER_TIMEOUT_MS: "60000" },
    }),
  ).toEqual({
    instances: 1,
    proxies: true,
    env: {
      ...CHAOS_TIMINGS,
      PGAPPNAME: "wagering-app",
      DB_POOL_MAX: "2",
      HANDLER_TIMEOUT_MS: "60000",
    },
  });
  expect(chaosOptions({ proxies: false }).proxies).toBe(true); // the proxies are the point
});
