// The door to PostgreSQL. MikroORM owns the pool, the entity manager of each operation and the transaction scope; the SQL of the money path is
// written out and runs on the transaction's own connection with real parameters (ADR 0001). A transaction carries its own timeouts, runs again
// in a new transaction when the database picks it as a deadlock victim, and a failure is seen by what it means (DbError), not by its driver.
import type { EntityManager, Knex } from "@mikro-orm/postgresql";
import { Client } from "pg";
import { log } from "../shared/logger";
import { classifySqlState } from "../shared/sqlstate";
import { DbError, isDatabaseError, toDbError } from "./db-error";
import { ENTITIES } from "./entities";
import { createOrm } from "./orm";
import { DatabaseAdmission, type AdmissionState } from "./admission";

// SQL with `?` placeholders, bound as parameters on the connection of the transaction. A `?` never appears inside a literal.
export interface Tx {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<number>; // the number of rows it touched
}

// What a read needs: a transaction has it, and so has the database (a statement on the pool), so a lookup can run in either.
export interface Reader {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
}

export interface DatabaseOptions {
  databaseUrl: string;
  poolMax: number;
  acquireTimeoutMs: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  // Client-side bounds. A frozen server never answers, so the statement timeout of the server cannot fire: these two make a request against
  // it fail in bounded time. Defaults: a second more than the statement timeout, and two seconds to connect.
  queryTimeoutMs?: number;
  connectTimeoutMs?: number;
  applicationName?: string;
  onQuery?: (sql: string) => void; // every statement, as the driver sends it (the tests read the order of the statements through it)
  // Called for every failure that says the database is not there (DbError of kind TRANSIENT_INFRA) from a transaction or a read: what feeds the
  // circuit breaker. Not for a rule of the schema, a lock that did not come or a deadlock: those are answers of a database that is working.
  onInfraFailure?: () => void;
  admission?: {
    maxQueue: number;
    maxWaitMs: number;
    onChange?: (state: AdmissionState) => void;
    onReject?: () => void;
  };
}

const MAX_ATTEMPTS = 3; // a transaction picked as a deadlock victim is run again, new, this many times in all

class KnexTx implements Tx {
  constructor(private readonly trx: Knex.Transaction) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.trx.raw(sql, params as never[])).rows as T[];
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.trx.raw(sql, params as never[])).rowCount ?? 0;
  }
}

export class Database implements Reader {
  private readonly admission?: DatabaseAdmission;
  private constructor(
    private readonly orm: Awaited<ReturnType<typeof createOrm>>,
    private readonly o: DatabaseOptions,
  ) {
    if (o.admission)
      this.admission = new DatabaseAdmission({
        maxInFlight: o.poolMax,
        ...o.admission,
      });
  }

  private admit<T>(fn: () => Promise<T>): Promise<T> {
    return this.admission ? this.admission.run(fn) : fn();
  }

  // Does not connect: the pool does it on first use, so a process that starts while Postgres is down stays alive.
  static async create(o: DatabaseOptions): Promise<Database> {
    const orm = await createOrm({
      databaseUrl: o.databaseUrl,
      poolMax: o.poolMax,
      acquireTimeoutMs: o.acquireTimeoutMs,
      applicationName: o.applicationName,
      queryTimeoutMs: o.queryTimeoutMs ?? o.statementTimeoutMs + 1_000,
      connectTimeoutMs: o.connectTimeoutMs ?? 2_000,
      entities: ENTITIES,
      // the pool warns, in text, that a connection it held was closed under it (a restart, a cut): a line of the log like any other, with no text
      onWarning: (message) =>
        log.warn({
          event: message.startsWith("Connection Error")
            ? "database_connection_lost"
            : "database_pool_warning",
        }),
    });
    if (o.onQuery) {
      const onQuery = o.onQuery;
      orm.em
        .getKnex()
        .on("query", (query: { sql: string }) => onQuery(query.sql));
    }
    return new Database(orm, o);
  }

  // One transaction. The first statement sets lock, statement and idle-in-transaction timeouts for it alone. An error that is not the
  // database's (a business error, a domain error) passes through as it is; the database's are DbErrors.
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.admit(() => this.transact(fn));
  }

  private async transact<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      // What the callback itself threw is the cause. On a frozen or dead connection the rollback that knex then tries fails too, and the error
      // that comes out of `transactional` is the one of that rollback ("Transaction query already complete"), which says nothing.
      let cause: unknown;
      try {
        return await this.orm.em.fork().transactional(async (em) => {
          const trx = em.getTransactionContext() as Knex.Transaction;
          try {
            await trx.raw(
              `select set_config('lock_timeout', ?, true), set_config('statement_timeout', ?, true), set_config('idle_in_transaction_session_timeout', ?, true)`,
              [
                `${this.o.lockTimeoutMs}ms`,
                `${this.o.statementTimeoutMs}ms`,
                `${this.o.idleInTransactionTimeoutMs}ms`,
              ],
            );
            return await fn(new KnexTx(trx));
          } catch (error) {
            cause = error;
            throw error;
          }
        });
      } catch (thrown) {
        const error = cause ?? thrown;
        if (!isDatabaseError(error)) throw error;
        const failure = toDbError(error);
        if (failure.kind === "RETRY_TRANSACTION" && attempt < MAX_ATTEMPTS)
          continue;
        throw this.seen(failure);
      }
    }
  }

  // One statement on the pool, no transaction.
  async read<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return this.admit(async () => {
      try {
        return (await this.orm.em.getKnex().raw(sql, params as never[]))
          .rows as T[];
      } catch (error) {
        throw this.seen(toDbError(error));
      }
    });
  }

  query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return this.read<T>(sql, params);
  }

  // The read side through the ORM: an entity manager of its own for the call, and the database's errors seen as DbError like everywhere else.
  async reading<T>(fn: (em: EntityManager) => Promise<T>): Promise<T> {
    return this.admit(async () => {
      try {
        return await fn(this.orm.em.fork());
      } catch (error) {
        throw isDatabaseError(error) ? this.seen(toDbError(error)) : error;
      }
    });
  }

  // An entity manager of its own, for the read side.
  em(): EntityManager {
    return this.orm.em.fork();
  }

  entityNames(): string[] {
    return Object.keys(this.orm.getMetadata().getAll());
  }

  // A failure that says the database is not there is told to whoever listens (the circuit breaker); the error itself goes on.
  private seen(failure: DbError): DbError {
    if (failure.kind === "TRANSIENT_INFRA") this.o.onInfraFailure?.();
    return failure;
  }

  // Is there a server that answers? A connection of its own, never one of the pool: a frozen server would keep a pooled connection for ever,
  // and probing it must not use up what the requests need. It answers or fails within the timeout, and a failed probe leaves no socket behind.
  async ping(timeoutMs: number): Promise<void> {
    const client = new Client({
      connectionString: this.o.databaseUrl,
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
      application_name: this.o.applicationName,
    });
    client.on("error", () => {});
    let answered = false;
    try {
      await client.connect();
      await client.query("select 1");
      answered = true;
    } catch (error) {
      throw toDbError(error);
    } finally {
      // a graceful end waits for a server that may never answer: when the probe failed the socket is destroyed
      if (answered) client.end().catch(() => {});
      else
        (
          client as unknown as { connection?: { stream?: { destroy(): void } } }
        ).connection?.stream?.destroy();
    }
  }

  async close(): Promise<void> {
    this.admission?.close();
    await this.orm.close();
  }
}

export { DbError, classifySqlState };
