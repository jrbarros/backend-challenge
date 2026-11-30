import { TEST_PG_PORT, TEST_SQS_PORT } from "./compose-wait";
import type { SqlClient } from "./sql";

// Tests drop databases and delete queues: nothing but the compose test stack may be reachable from them.
export class EnvGuardError extends Error {
  constructor(message: string) {
    super(`refusing to run: ${message}`);
    this.name = "EnvGuardError";
  }
}

const HOSTS = ["127.0.0.1", "localhost"];
const DATABASE_NAME = /^wagering_test(_[a-z0-9]+)?$/;
const QUERY_OVERRIDES = ["host", "hostaddr", "port", "dbname", "database"]; // libpq lets the query string replace the URL parts
// MikroORM writes this one into the process that configures it (it only chooses colours), so a test that boots an ORM in process must not
// make the next suite of the same run refuse to start.
const WRITTEN_BY_THE_ORM = new Set(["MIKRO_ORM_COLORS"]);
const SQS_VARIABLES = [
  "AWS_ENDPOINT_URL",
  "SQS_COMMAND_QUEUE_URL",
  "SQS_DLQ_URL",
  "SQS_EVENTS_QUEUE_URL",
];

// Messages name the variable and the offending part, never the whole URL: it may hold a password.
function checkServer(
  name: string,
  raw: string,
  schemes: string[],
  ports: number[],
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EnvGuardError(`${name} is not a URL`);
  }
  if (!schemes.includes(url.protocol))
    throw new EnvGuardError(
      `${name} scheme is "${url.protocol}", expected ${schemes.join(" or ")}`,
    );
  if (!HOSTS.includes(url.hostname))
    throw new EnvGuardError(
      `${name} host is "${url.hostname}", only ${HOSTS.join(" or ")} may be used`,
    );
  if (!ports.map(String).includes(url.port))
    throw new EnvGuardError(
      `${name} port is "${url.port}", the test stack listens on ${ports.join(" or ")}`,
    );
  return url;
}

// The test Postgres server, whatever the database: what the admin URL of createSuiteDatabase must be.
export function assertTestPostgresUrl(
  name: string,
  raw: string,
  proxyPorts: number[] = [],
): URL {
  const url = checkServer(
    name,
    raw,
    ["postgres:", "postgresql:"],
    [TEST_PG_PORT, ...proxyPorts],
  );
  const override = QUERY_OVERRIDES.find((k) => url.searchParams.has(k));
  if (override)
    throw new EnvGuardError(
      `${name} query string sets "${override}", which overrides the URL`,
    );
  return url;
}

// Layers 1 and 2 of the guard: what the environment points at. Variables that are not set are not checked.
// proxyPorts: ports of TCP proxies the caller put in front of the stack (the app behind a proxy gets the proxy's port).
export function assertTestEnvironment(
  env: Record<string, string | undefined>,
  opts: { proxyPorts?: number[] } = {},
): void {
  const proxyPorts = opts.proxyPorts ?? [];
  if (env.NODE_ENV !== "test")
    throw new EnvGuardError(`NODE_ENV is "${env.NODE_ENV}", it must be "test"`);
  const orm = Object.keys(env).filter(
    (k) => k.startsWith("MIKRO_ORM_") && !WRITTEN_BY_THE_ORM.has(k),
  );
  if (orm.length)
    throw new EnvGuardError(
      `${orm.join(", ")} can point the ORM at another database: unset it`,
    );
  if (env.DATABASE_URL !== undefined) {
    const database = assertTestPostgresUrl(
      "DATABASE_URL",
      env.DATABASE_URL,
      proxyPorts,
    ).pathname.slice(1);
    if (!DATABASE_NAME.test(database))
      throw new EnvGuardError(
        `DATABASE_URL database is "${database}", it must match ${DATABASE_NAME}`,
      );
  }
  for (const name of SQS_VARIABLES) {
    if (env[name] !== undefined)
      checkServer(
        name,
        env[name],
        ["http:", "https:"],
        [TEST_SQS_PORT, ...proxyPorts],
      );
  }
}

// Layer 3: ask the server which database this connection really reached.
export async function assertConnectedToTestDatabase(
  sql: SqlClient,
  expectedName: string,
): Promise<void> {
  const [row] = await sql.query<{ current_database: string }>(
    "select current_database()",
  );
  if (row?.current_database !== expectedName) {
    throw new EnvGuardError(
      `connected to database "${row?.current_database}", expected "${expectedName}"`,
    );
  }
}
