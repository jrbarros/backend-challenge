// The ORM of the service: MikroORM v6 (knex and tarn underneath) over PostgreSQL. It owns the connection pool, the entity manager of each
// operation (`em.fork()`) and the transaction scope (`em.transactional`). Experiments E5 and E6 (test/integration/orm-dead-connections.test.ts)
// show that this version gives its pool back when backends die mid-transaction, and that a dead idle client is not fatal; ADR 0001.
//
// How SQL runs inside a transaction, the contract of plan 4: through `(em.getTransactionContext() as Knex.Transaction).raw(sql, bindings)`,
// with `?` placeholders that bind as real parameters on the transaction's own connection. Not `em.getConnection().execute(...)`, which does
// not use the transaction, and not `em.execute(...)`, which writes the values into the SQL text on the client. A `?` inside a SQL string
// literal counts as a placeholder to knex: never write one.
import { type EntitySchema, MikroORM } from "@mikro-orm/postgresql";

export interface CreateOrmOptions {
  databaseUrl: string;
  poolMax?: number;
  acquireTimeoutMs?: number;
  // The connection name the server shows in pg_stat_activity (the chaos specs kill the app's backends by it). It is not read from the URL:
  // MikroORM keeps only host, port, user, password and database of a `clientUrl`. Unset, the `pg` driver reads PGAPPNAME.
  applicationName?: string;
  // Client-side bounds handed to the `pg` connection. A frozen server never answers, so the server-side statement_timeout cannot fire:
  // only these make a request against it fail in bounded time.
  queryTimeoutMs?: number;
  connectTimeoutMs?: number;
  entities?: EntitySchema<any>[];
  // What knex says about its pool (it prints to the console otherwise, in a format of its own). It gets the text of the message.
  onWarning?: (message: string) => void;
}

// A connection whose query ran out of time is not given out again. The `query_timeout` of the driver fails the query and leaves the client
// waiting for an answer that, on a socket that died unnoticed, never comes; the pool would hand the same client to the next request, which
// would wait behind that query and time out too, for as long as there is traffic. A healthy client has no active query when it is idle.
// shortcut: `_getActiveQuery` is private to pg 8 (`activeQuery` prints a deprecation warning, which broke "every line of the log is JSON");
// if a later pg drops it the check turns itself off, and the breaker test that reads once more after a drop is what fails.
const isReusable = (connection: unknown): boolean =>
  (connection as { _getActiveQuery?: () => unknown })._getActiveQuery?.() ==
  null;

// `connect: false`: a process that starts while Postgres is down must stay alive and answer 503 (X-1, X-4); the pool connects on first use.
export function createOrm(o: CreateOrmOptions): Promise<MikroORM> {
  const connection: Record<string, unknown> = {};
  if (o.applicationName) connection.application_name = o.applicationName;
  if (o.queryTimeoutMs) connection.query_timeout = o.queryTimeoutMs;
  if (o.connectTimeoutMs)
    connection.connectionTimeoutMillis = o.connectTimeoutMs;
  return MikroORM.init({
    clientUrl: o.databaseUrl,
    entities: o.entities ?? [],
    discovery: { warnWhenNoEntities: false },
    allowGlobalContext: false, // every operation forks its own entity manager
    pool: {
      min: 0,
      max: o.poolMax ?? 10,
      acquireTimeoutMillis: o.acquireTimeoutMs ?? 3000,
    },
    driverOptions: {
      connection,
      pool: { validate: isReusable },
      ...(o.onWarning
        ? {
            log: {
              warn: o.onWarning,
              error: o.onWarning,
              deprecate: o.onWarning,
            },
          }
        : {}),
    },
    connect: false,
  });
}
