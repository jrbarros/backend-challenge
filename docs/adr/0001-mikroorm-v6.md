# 0001. MikroORM v6 owns the pool and the transaction scope; the money path is explicit SQL

**Status:** accepted

## Context

The challenge asks for MikroORM (preferred) or TypeORM, and for the ORM, the mapping of `Money` and the transaction strategy to be justified. Whichever ORM is chosen owns the pool, and the pool has to stay usable when a connection dies in the middle of a transaction: if a `ROLLBACK` on a dead connection does not return the client to the pool, after as many dead backends as the pool size every `acquire` hangs. The money path also needs things an ORM does not express: `SELECT ... FOR NO KEY UPDATE`, `INSERT ... ON CONFLICT DO NOTHING` without a conflict target, partial unique indexes and `RETURNING`.

## Decision

- MikroORM **v6** (`@mikro-orm/postgresql`, knex and tarn underneath), created by `createOrm` in `src/database/orm.ts` with `allowGlobalContext: false`, one `em.fork()` per operation, `em.transactional()` for the transaction scope and the pool settings of the configuration.
- Experiments E5 and E6 are a test in the suite (`test/integration/orm-dead-connections.test.ts`): six backends terminated in the middle of a transaction against a pool of two leave the pool serving at once, and a dead idle client does not take the process down.
- SQL inside a transaction runs through `(em.getTransactionContext() as Knex.Transaction).raw(sql, bindings)` with `?` placeholders: real bound parameters on the transaction's own connection. `em.getConnection().execute(...)` does not use the transaction and `em.execute(...)` writes the values into the SQL text on the client; the same test pins both facts.
- Entities are `EntitySchema` objects over row types (never over the domain classes) and serve the read side and the drift check between entities and the catalog. Money rows are written with explicit SQL.
- `Money` is `bigint` cents in the domain; `numeric(20,2)` columns are read as strings and converted by the mapper (ADR 0003).
- `connect: false`: the process starts and stays alive with Postgres down; the pool connects on first use.

## Consequences

- The ORM gives the pool, a fresh entity manager per operation, the transaction scope and the entity metadata; it does not decide locking or conflict handling, the SQL does, and the SQL is readable in the repositories.
- `LockMode` of the ORM is not used: it cannot emit `FOR NO KEY UPDATE`, and that lock is what avoids the `FOR KEY SHARE` deadlock of the foreign key (ADR 0004).
- `application_name` and the client-side query and connect timeouts are passed through `driverOptions.connection`, because MikroORM keeps only host, port, user, password and database of a connection URL.
- Rejected: MikroORM 7 with Kysely (not adopted because it was not proved to keep the pool usable after a connection dies; v6 is covered by `test/integration/orm-dead-connections.test.ts`), TypeORM (no proof against dead connections), no ORM at all (the challenge says to use one of the two). If a later change needs v7 and a workaround, the model to follow is a guard that releases clients on `error` and `end` using only public events of `pg`, not a patch of private fields or of the driver.
