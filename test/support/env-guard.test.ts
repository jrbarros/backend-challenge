import { expect, test } from "bun:test";
import {
  assertConnectedToTestDatabase,
  assertTestEnvironment,
  assertTestPostgresUrl,
  EnvGuardError,
} from "./env-guard";
import type { SqlClient } from "./sql";

type Env = Record<string, string | undefined>;
const okEnv: Env = {
  NODE_ENV: "test",
  DATABASE_URL:
    "postgres://postgres:postgres@127.0.0.1:55432/wagering_test_ab12cd34",
  AWS_ENDPOINT_URL: "http://127.0.0.1:14566",
  SQS_COMMAND_QUEUE_URL: "http://127.0.0.1:14566/000000000000/commands.fifo",
};
const refused = (env: Env) =>
  expect(() => assertTestEnvironment(env)).toThrow(EnvGuardError);
const messageOf = (env: Env) => {
  try {
    assertTestEnvironment(env);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

test("guard accepts the test infrastructure", () => {
  expect(() => assertTestEnvironment(okEnv)).not.toThrow();
  expect(() =>
    assertTestEnvironment({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:55432/wagering_test",
      AWS_ENDPOINT_URL: "http://localhost:14566",
    }),
  ).not.toThrow();
  expect(() => assertTestEnvironment({ NODE_ENV: "test" })).not.toThrow(); // nothing configured points anywhere
});

test.each([
  ["wrong host", "postgres://u:p@db.example.com:55432/wagering_test_x"],
  ["wrong port", "postgres://u:p@127.0.0.1:5432/wagering_test_x"],
  ["no port", "postgres://u:p@127.0.0.1/wagering_test_x"],
  [
    "a host hidden in the userinfo",
    "postgres://127.0.0.1:55432@db.example.com:5432/wagering_test_x",
  ],
  [
    "more than one host",
    "postgres://u:p@127.0.0.1:55432,db.example.com:5432/wagering_test_x",
  ],
  [
    "a scheme that is not postgres",
    "mysql://u:p@127.0.0.1:55432/wagering_test_x",
  ],
  ["something that is not a URL", "not a url"],
  ["wrong database", "postgres://u:p@127.0.0.1:55432/postgres"],
  [
    "a name that only ends like the test name",
    "postgres://u:p@127.0.0.1:55432/xwagering_test",
  ],
  [
    "a name that continues after the test name",
    "postgres://u:p@127.0.0.1:55432/wagering_test_x_prod",
  ],
  ["an empty suffix", "postgres://u:p@127.0.0.1:55432/wagering_test_"],
  ["no database", "postgres://u:p@127.0.0.1:55432"],
])("guard refuses DATABASE_URL: %s", (_n, url) =>
  refused({ NODE_ENV: "test", DATABASE_URL: url }),
);

test.each(["host", "hostaddr", "port", "dbname", "database"])(
  "guard refuses a DATABASE_URL query that overrides %s",
  (key) =>
    refused({ ...okEnv, DATABASE_URL: `${okEnv.DATABASE_URL}?${key}=x` }),
);

test.each([
  "AWS_ENDPOINT_URL",
  "SQS_COMMAND_QUEUE_URL",
  "SQS_DLQ_URL",
  "SQS_EVENTS_QUEUE_URL",
])("guard refuses %s on another port or host", (name) => {
  refused({ ...okEnv, [name]: "http://127.0.0.1:4566/000000000000/q.fifo" });
  refused({
    ...okEnv,
    [name]: "https://sqs.us-east-1.amazonaws.com/000000000000/q.fifo",
  });
  refused({ ...okEnv, [name]: "not a url" });
});

test.each(["production", "development", "", undefined])(
  "guard refuses NODE_ENV %p",
  (value) => refused({ ...okEnv, NODE_ENV: value }),
);

test("guard refuses MIKRO_ORM_* variables", () => {
  expect(() =>
    assertTestEnvironment({ ...okEnv, MIKRO_ORM_CLIENT_URL: "x" }),
  ).toThrow(/MIKRO_ORM_CLIENT_URL/);
  refused({ ...okEnv, MIKRO_ORM_DB_NAME: "x" });
});

// MikroORM writes this one itself, into the process that configures it (Configuration.js), so a test file that boots an ORM in process
// would otherwise make every later suite of the same `bun test` run refuse to start. It only chooses colours: it cannot point anywhere.
test("guard lets MIKRO_ORM_COLORS through and still refuses every other MIKRO_ORM_* variable, naming only those", () => {
  expect(() =>
    assertTestEnvironment({ ...okEnv, MIKRO_ORM_COLORS: "false" }),
  ).not.toThrow();
  expect(() =>
    assertTestEnvironment({
      ...okEnv,
      MIKRO_ORM_COLORS: "false",
      MIKRO_ORM_DB_NAME: "x",
    }),
  ).toThrow(/MIKRO_ORM_DB_NAME/);
  expect(() =>
    assertTestEnvironment({
      ...okEnv,
      MIKRO_ORM_COLORS: "false",
      MIKRO_ORM_DB_NAME: "x",
    }),
  ).not.toThrow(/MIKRO_ORM_COLORS/);
});

test("guard messages never echo the password", () => {
  for (const url of [
    "postgres://u:hunter2@db.example.com:55432/wagering_test_x",
    "postgres://u:hunter2@127.0.0.1:5432/wagering_test_x",
    "postgres://u:hunter2@127.0.0.1:55432/postgres",
    "mysql://u:hunter2@127.0.0.1:55432/wagering_test_x",
    "postgres://u:hunter2@[bad",
  ]) {
    const message = messageOf({ NODE_ENV: "test", DATABASE_URL: url });
    expect(message).not.toBe("");
    expect(message).not.toContain("hunter2");
  }
});

// Fake of the one query the guard sends: it answers only to select current_database().
const fakeSql = (database: string): SqlClient => ({
  query: async (text: string) =>
    (/select current_database\(\)/i.test(text)
      ? [{ current_database: database }]
      : []) as never,
  close: async () => {},
});

test("assertConnectedToTestDatabase passes when current_database() is the expected name", async () => {
  await assertConnectedToTestDatabase(
    fakeSql("wagering_test_a"),
    "wagering_test_a",
  );
});

test("assertConnectedToTestDatabase refuses another database and names both", async () => {
  const failure = assertConnectedToTestDatabase(
    fakeSql("postgres"),
    "wagering_test_a",
  );
  await expect(failure).rejects.toThrow(EnvGuardError);
  await expect(failure).rejects.toThrow(/"postgres".*"wagering_test_a"/);
});

test("assertTestPostgresUrl accepts the test server with any database, as the admin URL needs", () => {
  expect(
    assertTestPostgresUrl(
      "adminUrl",
      "postgres://postgres:postgres@127.0.0.1:55432/postgres",
    ).pathname,
  ).toBe("/postgres");
  expect(
    assertTestPostgresUrl(
      "adminUrl",
      "postgresql://u:p@localhost:55432/anything",
    ).hostname,
  ).toBe("localhost");
});

test.each([
  ["the wrong port", "postgres://postgres:postgres@127.0.0.1:5432/postgres"],
  [
    "the wrong host",
    "postgres://postgres:postgres@db.example.com:55432/postgres",
  ],
  [
    "a host override in the query",
    "postgres://postgres:postgres@127.0.0.1:55432/postgres?host=db.example.com",
  ],
  ["something that is not a URL", "nope"],
])("assertTestPostgresUrl refuses %s and names the variable", (_n, url) => {
  expect(() => assertTestPostgresUrl("adminUrl", url)).toThrow(EnvGuardError);
  expect(() => assertTestPostgresUrl("adminUrl", url)).toThrow(/adminUrl/);
});

const proxied: Env = {
  NODE_ENV: "test",
  DATABASE_URL:
    "postgres://postgres:postgres@127.0.0.1:60001/wagering_test_ab12cd34",
  AWS_ENDPOINT_URL: "http://127.0.0.1:60002",
  SQS_COMMAND_QUEUE_URL: "http://127.0.0.1:60002/000000000000/commands.fifo",
};

test("guard accepts the ports of proxies in front of the stack, only when the caller names them", () => {
  expect(() =>
    assertTestEnvironment(proxied, { proxyPorts: [60001, 60002] }),
  ).not.toThrow();
  expect(() => assertTestEnvironment(proxied)).toThrow(EnvGuardError);
  expect(() => assertTestEnvironment(proxied, { proxyPorts: [60001] })).toThrow(
    EnvGuardError,
  ); // 60002 was not named
  expect(() =>
    assertTestEnvironment(okEnv, { proxyPorts: [60001] }),
  ).not.toThrow(); // the stack's own ports stay valid
});

test("a proxy port loosens nothing but the port", () => {
  const opts = { proxyPorts: [60001] };
  for (const url of [
    "postgres://u:p@db.example.com:60001/wagering_test_x",
    "postgres://u:p@127.0.0.1:60001/postgres",
    "postgres://u:p@127.0.0.1:60001/wagering_test_x?port=5432",
    "mysql://u:p@127.0.0.1:60001/wagering_test_x",
  ]) {
    expect(() =>
      assertTestEnvironment({ NODE_ENV: "test", DATABASE_URL: url }, opts),
    ).toThrow(EnvGuardError);
  }
  expect(() =>
    assertTestEnvironment(
      { NODE_ENV: "test", AWS_ENDPOINT_URL: "http://db.example.com:60001" },
      opts,
    ),
  ).toThrow(EnvGuardError);
  expect(() =>
    assertTestEnvironment(
      { ...proxied, NODE_ENV: "production" },
      { proxyPorts: [60001, 60002] },
    ),
  ).toThrow(EnvGuardError);
});

test("the port message names every port that would have been accepted", () => {
  expect(() =>
    assertTestEnvironment(
      {
        NODE_ENV: "test",
        DATABASE_URL: "postgres://u:p@127.0.0.1:5432/wagering_test_x",
      },
      { proxyPorts: [60001] },
    ),
  ).toThrow(/55432 or 60001/);
});
