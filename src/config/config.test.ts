import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Config, ConfigError, ENV_REFERENCE, loadConfig } from "./config";

const QUEUES = {
  SQS_COMMAND_QUEUE_URL: "http://q/c",
  SQS_DLQ_URL: "http://q/d",
  SQS_EVENTS_QUEUE_URL: "http://q/e",
};
// all roles are the default, and the consumer and the publisher need their queues
const base = {
  NODE_ENV: "test",
  DATABASE_URL:
    "postgres://postgres:s3cret-p4ss@127.0.0.1:55432/wagering_test_x",
  ...QUEUES,
};
const load = (extra: Record<string, string | undefined> = {}): Config =>
  loadConfig({ ...base, ...extra });
const refuses = (extra: Record<string, string | undefined>, message: RegExp) =>
  expect(() => load(extra)).toThrow(message);

test("the defaults are the values of production", () => {
  const c = load();
  expect([
    c.nodeEnv,
    c.port,
    [...c.roles].sort(),
    c.aws.region,
    c.aws.endpoint,
    c.faultInjection,
    c.logLevel,
  ] as unknown[]).toEqual([
    "test",
    3000,
    ["consumer", "http", "publisher", "worker"],
    "us-east-1",
    undefined,
    undefined,
    "info",
  ]);
  expect(c.timings).toEqual({
    pendingTtlMs: 3_600_000,
    pendingBackoffBaseMs: 1_000,
    pendingBackoffCapMs: 300_000,
    pendingPollMs: 1_000,
    recoveryGraceMs: 600_000,
    outboxLeaseMs: 30_000,
    outboxPollMs: 200,
    sqsVisibilityTimeoutS: 30,
    sqsLongPollS: 20,
    handlerTimeoutMs: 15_000,
    breakerCooldownMinMs: 1_000,
    breakerCooldownMaxMs: 30_000,
    lockTimeoutMs: 2_000,
    statementTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 15_000,
    dbPoolMax: 20,
    dbAcquireTimeoutMs: 3_000,
    dbQueueMax: 128,
    dbQueueWaitMs: 500,
    outboxDbPoolMax: 3,
    walletMaxInFlight: 1,
    walletMaxQueue: 200,
    walletMaxWaitMs: 5_000,
    messageMaxFailures: 8,
    consumerConcurrency: 10,
    shutdownGraceMs: 20_000,
    httpKeepAliveMs: 65_000,
    outboxClaimBatch: 100,
    outboxBatchPerAggregate: 10,
    outboxParallelism: 5,
    outboxRequestTimeoutMs: 5_000,
    outboxRetentionHours: 72,
    inboxRetentionDays: 7,
    purgeIntervalMs: 60_000,
    pendingLeaseMs: 30_000,
    pendingBatch: 20,
    pendingConcurrency: 4,
  });
  expect(c.instanceId).not.toBe("");
});

test("every variable of the contract overrides its default", () => {
  const c = load({
    PORT: "8080",
    INSTANCE_ID: "i-7",
    APP_ROLES: "http,worker",
    AWS_ENDPOINT_URL: "http://127.0.0.1:14566",
    AWS_REGION: "sa-east-1",
    LOG_LEVEL: "warn",
    PENDING_TTL_MS: "3000",
    PENDING_BACKOFF_BASE_MS: "500",
    PENDING_BACKOFF_CAP_MS: "4000",
    PENDING_POLL_MS: "200",
    RECOVERY_GRACE_MS: "3000",
    OUTBOX_LEASE_MS: "2000",
    OUTBOX_POLL_MS: "100",
    SQS_VISIBILITY_TIMEOUT_S: "5",
    SQS_LONG_POLL_S: "1",
    HANDLER_TIMEOUT_MS: "3000",
    BREAKER_COOLDOWN_MIN_MS: "200",
    BREAKER_COOLDOWN_MAX_MS: "800",
    LOCK_TIMEOUT_MS: "500",
    STATEMENT_TIMEOUT_MS: "2000",
    IDLE_IN_TRANSACTION_TIMEOUT_MS: "9000",
    DB_POOL_MAX: "2",
    DB_ACQUIRE_TIMEOUT_MS: "1500",
    DB_QUEUE_MAX: "4",
    DB_QUEUE_WAIT_MS: "80",
    OUTBOX_DB_POOL_MAX: "1",
    WALLET_MAX_IN_FLIGHT: "2",
    WALLET_MAX_QUEUE: "5",
    WALLET_MAX_WAIT_MS: "300",
    MESSAGE_MAX_FAILURES: "3",
    CONSUMER_CONCURRENCY: "4",
    SHUTDOWN_GRACE_MS: "5000",
    HTTP_KEEP_ALIVE_TIMEOUT_MS: "9000",
    OUTBOX_CLAIM_BATCH: "50",
    OUTBOX_BATCH_PER_AGGREGATE: "5",
    OUTBOX_PARALLELISM: "2",
    OUTBOX_REQUEST_TIMEOUT_MS: "300",
    OUTBOX_RETENTION_HOURS: "24",
    INBOX_RETENTION_DAYS: "3",
    PURGE_INTERVAL_MS: "5000",
    PENDING_LEASE_MS: "9000",
    PENDING_BATCH: "7",
    PENDING_CONCURRENCY: "2",
  });
  expect([
    c.port,
    c.instanceId,
    [...c.roles].sort(),
    c.aws,
    c.logLevel,
  ]).toEqual([
    8080,
    "i-7",
    ["http", "worker"],
    { endpoint: "http://127.0.0.1:14566", region: "sa-east-1" },
    "warn",
  ]);
  expect(c.timings).toEqual({
    pendingTtlMs: 3000,
    pendingBackoffBaseMs: 500,
    pendingBackoffCapMs: 4000,
    pendingPollMs: 200,
    recoveryGraceMs: 3000,
    outboxLeaseMs: 2000,
    outboxPollMs: 100,
    sqsVisibilityTimeoutS: 5,
    sqsLongPollS: 1,
    handlerTimeoutMs: 3000,
    breakerCooldownMinMs: 200,
    breakerCooldownMaxMs: 800,
    lockTimeoutMs: 500,
    statementTimeoutMs: 2000,
    idleInTransactionTimeoutMs: 9000,
    dbPoolMax: 2,
    dbAcquireTimeoutMs: 1500,
    dbQueueMax: 4,
    dbQueueWaitMs: 80,
    outboxDbPoolMax: 1,
    walletMaxInFlight: 2,
    walletMaxQueue: 5,
    walletMaxWaitMs: 300,
    messageMaxFailures: 3,
    consumerConcurrency: 4,
    shutdownGraceMs: 5000,
    httpKeepAliveMs: 9000,
    outboxClaimBatch: 50,
    outboxBatchPerAggregate: 5,
    outboxParallelism: 2,
    outboxRequestTimeoutMs: 300,
    outboxRetentionHours: 24,
    inboxRetentionDays: 3,
    purgeIntervalMs: 5000,
    pendingLeaseMs: 9000,
    pendingBatch: 7,
    pendingConcurrency: 2,
  });
});

test("NODE_ENV has to be said: there is no silent development default for a service that can run failure hooks", () => {
  refuses({ NODE_ENV: undefined }, /NODE_ENV/);
  refuses({ NODE_ENV: "" }, /NODE_ENV/);
  refuses({ NODE_ENV: "staging" }, /NODE_ENV/);
  for (const nodeEnv of ["development", "production"])
    expect(load({ NODE_ENV: nodeEnv }).nodeEnv as string).toBe(nodeEnv);
});

test("DATABASE_URL is required and has to be a postgres URL, and no message ever shows its password", () => {
  refuses({ DATABASE_URL: undefined }, /DATABASE_URL/);
  refuses({ DATABASE_URL: "not a url" }, /DATABASE_URL/);
  refuses({ DATABASE_URL: "mysql://u:s3cret-p4ss@h/db" }, /DATABASE_URL/);
  for (const bad of ["mysql://u:s3cret-p4ss@h/db", "http://u:s3cret-p4ss@h"]) {
    try {
      load({ DATABASE_URL: bad });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain("s3cret-p4ss");
    }
  }
});

test('a timing is a positive whole number of decimal digits: "false", "0x10", "1e3", "0", "-5", "1.5" and words are errors', () => {
  for (const bad of [
    "false",
    "true",
    "0x10",
    "1e3",
    "0",
    "-5",
    "1.5",
    "ten",
    " 5",
    "5 ",
    "+5",
  ])
    refuses({ LOCK_TIMEOUT_MS: bad }, /LOCK_TIMEOUT_MS/);
  expect(load({ LOCK_TIMEOUT_MS: "" }).timings.lockTimeoutMs).toBe(2000); // an empty variable is an unset one
});

test("PORT is between 1 and 65535", () => {
  for (const bad of ["0", "65536", "http", "-1", "80.5"])
    refuses({ PORT: bad }, /PORT/);
  expect(load({ PORT: "65535" }).port).toBe(65535);
});

test("APP_ROLES is a list of the four roles; an unknown or an empty role is an error", () => {
  expect([...load({ APP_ROLES: "http" }).roles]).toEqual(["http"]);
  expect([...load({ APP_ROLES: " http , worker " }).roles].sort()).toEqual([
    "http",
    "worker",
  ]);
  refuses({ APP_ROLES: "http,api" }, /APP_ROLES.*api/);
  refuses({ APP_ROLES: "http,,worker" }, /APP_ROLES/);
});

test("the consumer needs its two queues and the publisher its one", () => {
  refuses(
    { APP_ROLES: "consumer", SQS_COMMAND_QUEUE_URL: undefined },
    /SQS_COMMAND_QUEUE_URL/,
  );
  refuses({ APP_ROLES: "consumer", SQS_DLQ_URL: undefined }, /SQS_DLQ_URL/);
  refuses(
    { APP_ROLES: "publisher", SQS_EVENTS_QUEUE_URL: undefined },
    /SQS_EVENTS_QUEUE_URL/,
  );
  expect(load({ APP_ROLES: "consumer,publisher" }).sqs).toEqual({
    commandQueueUrl: "http://q/c",
    dlqUrl: "http://q/d",
    eventsQueueUrl: "http://q/e",
  });
  // a role that does not use the queues does not need them
  expect(
    load({
      APP_ROLES: "http,worker",
      SQS_COMMAND_QUEUE_URL: undefined,
      SQS_DLQ_URL: undefined,
      SQS_EVENTS_QUEUE_URL: undefined,
    }).sqs,
  ).toEqual({
    commandQueueUrl: undefined,
    dlqUrl: undefined,
    eventsQueueUrl: undefined,
  });
});

test("the queues must be three different ones: the events must never go to the command queue, and the dead letters never back to it", () => {
  refuses(
    { SQS_EVENTS_QUEUE_URL: "http://q/c" },
    /SQS_COMMAND_QUEUE_URL and SQS_EVENTS_QUEUE_URL must be different/,
  );
  refuses(
    { SQS_DLQ_URL: "http://q/c" },
    /SQS_COMMAND_QUEUE_URL and SQS_DLQ_URL must be different/,
  );
  refuses(
    { SQS_EVENTS_QUEUE_URL: "http://q/d" },
    /SQS_DLQ_URL and SQS_EVENTS_QUEUE_URL must be different/,
  );
});

// A-7, the config half
test("FAULT_INJECTION is empty or one of the declared points, and a point outside NODE_ENV=test stops the boot", () => {
  expect(load({ FAULT_INJECTION: "" }).faultInjection).toBeUndefined();
  for (const point of [
    "fail_before_commit",
    "crash_after_commit_before_ack",
    "crash_after_send_before_mark",
  ])
    expect(load({ FAULT_INJECTION: point }).faultInjection as string).toBe(
      point,
    );
  refuses({ FAULT_INJECTION: "crash_whenever" }, /FAULT_INJECTION/);
  for (const nodeEnv of ["production", "development"])
    refuses(
      { NODE_ENV: nodeEnv, FAULT_INJECTION: "fail_before_commit" },
      /FAULT_INJECTION.*NODE_ENV/,
    );
  expect(
    load({ NODE_ENV: "production", FAULT_INJECTION: "" }).faultInjection,
  ).toBeUndefined();
});

test("LOG_LEVEL is a level pino knows", () => {
  refuses({ LOG_LEVEL: "loud" }, /LOG_LEVEL/);
  expect(load({ LOG_LEVEL: "debug" }).logLevel).toBe("debug");
});

// What the publisher may take to send one claim has to fit in its lease, or two publishers would send the same events at once.
test("the timeout of an outbox request is a quarter of the lease, to five seconds, unless it is set", () => {
  expect(load({ OUTBOX_LEASE_MS: "2000" }).timings.outboxRequestTimeoutMs).toBe(
    500,
  );
  expect(load({ OUTBOX_LEASE_MS: "8000" }).timings.outboxRequestTimeoutMs).toBe(
    2000,
  );
  expect(
    load({ OUTBOX_LEASE_MS: "60000" }).timings.outboxRequestTimeoutMs,
  ).toBe(5000);
  expect(
    load({ OUTBOX_LEASE_MS: "60000", OUTBOX_REQUEST_TIMEOUT_MS: "1500" })
      .timings.outboxRequestTimeoutMs,
  ).toBe(1500);
});

test("the lease of the outbox must cover the worst case of a claim: the boot fails, with the lease, the timeout and the minimum, when it does not", () => {
  // 100 events, 10 per call, 5 calls at a time: two rounds, each up to the timeout, twice over
  expect(() =>
    load({ OUTBOX_LEASE_MS: "2000", OUTBOX_REQUEST_TIMEOUT_MS: "5000" }),
  ).toThrow(/OUTBOX_LEASE_MS.*2000.*OUTBOX_REQUEST_TIMEOUT_MS.*5000.*20000/);
  expect(() =>
    load({ OUTBOX_LEASE_MS: "10000", OUTBOX_REQUEST_TIMEOUT_MS: "3000" }),
  ).toThrow(/10000.*3000.*12000/);
  expect(load({ OUTBOX_LEASE_MS: "30000" }).timings.outboxLeaseMs).toBe(30_000); // the production default
  expect(load({ OUTBOX_LEASE_MS: "2000" }).timings.outboxRequestTimeoutMs).toBe(
    500,
  ); // the lease of the test cluster, with the timeout derived from it: exactly enough
  expect(
    load({ OUTBOX_LEASE_MS: "12000", OUTBOX_REQUEST_TIMEOUT_MS: "3000" })
      .timings.outboxLeaseMs,
  ).toBe(12_000); // the boundary
});

test("an instance that does not publish does not care about the lease of the outbox", () => {
  expect(
    load({
      APP_ROLES: "http",
      OUTBOX_LEASE_MS: "2000",
      OUTBOX_REQUEST_TIMEOUT_MS: "5000",
    }).timings.outboxLeaseMs,
  ).toBe(2000);
});

test("the reference of the environment (what the README shows) names every variable the configuration reads, once, and no other", () => {
  const source = readFileSync(new URL("./config.ts", import.meta.url), "utf8");
  const read = new Set(
    [
      ...source.matchAll(
        /(?:raw|integer)\(\s*env,\s*["']([A-Z][A-Z0-9_]+)["']/g,
      ),
    ].map((m) => m[1]!),
  );
  for (const [, name] of source.matchAll(
    /^  \[\s*["']\w+["'],\s*["']([A-Z][A-Z0-9_]+)["'],\s*[0-9_]+,/gm,
  ))
    read.add(name!);
  expect(read.size).toBeGreaterThan(40); // the scan found the reads: the 32 of the table and the ones read one by one
  const named = ENV_REFERENCE.map((v) => v.name);
  expect(new Set(named).size).toBe(named.length);
  expect([...named].sort()).toEqual([...read].sort());
  for (const v of ENV_REFERENCE)
    expect({
      name: v.name,
      said: v.fallback.length > 0 && v.meaning.length > 10,
    }).toEqual({ name: v.name, said: true });
});

test("a default of the reference is the default the configuration uses", () => {
  const timings = loadConfig(base).timings as unknown as Record<string, number>;
  const byName = new Map(ENV_REFERENCE.map((v) => [v.name, v.fallback]));
  expect(byName.get("PENDING_TTL_MS")).toBe(String(timings.pendingTtlMs));
  expect(byName.get("DB_POOL_MAX")).toBe(String(timings.dbPoolMax));
  expect(byName.get("OUTBOX_LEASE_MS")).toBe(String(timings.outboxLeaseMs));
  expect(byName.get("PORT")).toBe(String(loadConfig(base).port));
});
