// Migration 0005: the runtime role. The service connects as `wagering_app`, which owns nothing: it can write what the service writes and
// nothing else, so the immutability of the ledger holds against the application itself (DESIGN 6.5, "Papéis").
import { expect } from "bun:test";
import { appUrl } from "../../support/app-role";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { readFileSync } from "node:fs";
import { migrate } from "../../../src/database/migrator";
import { APP_ROLE_PASSWORD } from "../../support/app-role";
import { connectSql } from "../../support/sql";
import { emptyDatabase, expectSqlError, useSchemaDb } from "./_db";
import {
  asSql,
  claimTransaction,
  insertInbox,
  insertLedger,
  insertOutbox,
  ledgerRow,
  seedWalletWithBet,
  transactionRow,
  withClient,
} from "./_rows";

const schema = useSchemaDb();
const DENIED = { code: "42501" };

const TABLES = [
  "wallets",
  "wager_transactions",
  "wallet_ledger_entries",
  "inbox_messages",
  "outbox_messages",
  "message_failures",
  "schema_migrations",
] as const;
const PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "TRIGGER",
  "REFERENCES",
] as const;
// what the service needs, table by table, and nothing more
const GRANTED: Record<(typeof TABLES)[number], string[]> = {
  wallets: ["SELECT", "INSERT", "UPDATE"],
  wager_transactions: ["SELECT", "INSERT", "UPDATE"],
  wallet_ledger_entries: ["SELECT", "INSERT"],
  inbox_messages: ["SELECT", "INSERT", "DELETE"],
  outbox_messages: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  message_failures: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  schema_migrations: [],
};

needs("schema")(
  "the privileges of the runtime role are exactly the ones the service needs, table by table",
  async () => {
    const { owner } = await schema();
    await owner.query("select 1 from schema_migrations limit 1"); // the table exists, so a missing grant is a decision and not an absence
    const actual: Record<string, string[]> = {};
    for (const table of TABLES) {
      actual[table] = [];
      for (const privilege of PRIVILEGES) {
        const [row] = await owner.query<{ ok: boolean }>(
          "select has_table_privilege($1, $2, $3) as ok",
          ["wagering_app", table, privilege],
        );
        if (row!.ok) actual[table]!.push(privilege);
      }
    }
    expect(actual).toEqual(GRANTED);
  },
);

needs("schema")(
  "the runtime role is not a superuser and cannot create databases or roles",
  async () => {
    const { owner } = await schema();
    const [role] = await owner.query<{
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolcanlogin: boolean;
    }>(
      `select rolsuper, rolcreatedb, rolcreaterole, rolcanlogin from pg_roles where rolname = 'wagering_app'`,
    );
    expect(role).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolcanlogin: true,
    });
  },
);

needs("schema")(
  "as the app: the ledger cannot be updated, deleted, truncated or have its trigger switched off",
  async () => {
    const { url, app } = await schema();
    const { betEntry } = await seedWalletWithBet(url);
    await expectSqlError(
      app.query(
        "update wallet_ledger_entries set amount = amount where id = $1",
        [betEntry.id],
      ),
      DENIED,
    );
    await expectSqlError(
      app.query("delete from wallet_ledger_entries where id = $1", [
        betEntry.id,
      ]),
      DENIED,
    );
    await expectSqlError(app.query("truncate wallet_ledger_entries"), DENIED);
    await expectSqlError(
      app.query("alter table wallet_ledger_entries disable trigger all"),
      DENIED,
    );
    await expectSqlError(
      app.query(
        "drop trigger trg_ledger_no_update_delete on wallet_ledger_entries",
      ),
      DENIED,
    );
  },
);

needs("schema")(
  "as the app: transactions are never deleted and the migrations table is out of reach",
  async () => {
    const { url, app } = await schema();
    const { bet } = await seedWalletWithBet(url);
    await expectSqlError(
      app.query("delete from wager_transactions where id = $1", [bet.id]),
      DENIED,
    );
    await expectSqlError(app.query("truncate wager_transactions"), DENIED);
    await expectSqlError(app.query("select * from schema_migrations"), DENIED);
    await expectSqlError(
      app.query("update inbox_messages set payload_hash = payload_hash"),
      DENIED,
    ); // the inbox is insert, select and delete only
  },
);

needs("schema")("as the app: no DDL of any kind", async () => {
  const { app } = await schema();
  await expectSqlError(app.query("create table sneaky (id int)"), DENIED);
  await expectSqlError(
    app.query("create index sneaky on wallets (balance)"),
    DENIED,
  );
  await expectSqlError(
    app.query("alter table wallets add column sneaky int"),
    DENIED,
  );
  await expectSqlError(app.query("drop table wallets"), DENIED);
  await expectSqlError(app.query("truncate wallets"), DENIED);
  await expectSqlError(
    app.query(
      "create function sneaky() returns int language sql as $$ select 1 $$",
    ),
    DENIED,
  );
});

needs("schema")(
  "as the app: the whole write path of the service works, in one transaction",
  async () => {
    const { url, owner } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    await withClient(appUrl(url), async (client) => {
      const sql = asSql(client);
      await client.query("begin");
      await client.query(
        `select set_config('lock_timeout', '2000', true), set_config('statement_timeout', '5000', true), set_config('idle_in_transaction_session_timeout', '15000', true)`,
      );
      expect(
        (
          await client.query(
            "select id from wallets where id = $1 for no key update",
            [wallet.id],
          )
        ).rows,
      ).toHaveLength(1);
      const row = transactionRow(wallet.id, { playerId: wallet.playerId });
      expect(await claimTransaction(sql, row)).toBe(true);
      await client.query(
        `update wager_transactions set status = 'PROCESSED', processed_at = now(), result_balance_amount = '80.00', result_balance_currency = 'BRL' where id = $1`,
        [row.id],
      );
      await insertLedger(
        sql,
        ledgerRow(wallet.id, row.id, {
          walletVersion: 3,
          balanceBefore: "90.00",
          balanceAfter: "80.00",
        }),
      );
      await client.query(
        "update wallets set balance = $2, version = 3, updated_at = now() where id = $1",
        [wallet.id, "80.00"],
      );
      await insertOutbox(sql, { aggregateId: wallet.id });
      await insertInbox(sql, "wager-commands", `msg-${uuid()}`);
      await client.query("commit");
    });
    expect(
      (
        await owner.query<{ balance: string; version: number }>(
          "select balance, version from wallets where id = $1",
          [wallet.id],
        )
      )[0],
    ).toEqual({ balance: "80.00", version: 3 });
  },
);

needs("schema")(
  "as the app: the publisher and the retention can do their work, and still cannot delete an unpublished event",
  async () => {
    const { app } = await schema();
    const pending = await insertOutbox(app);
    const done = await insertOutbox(app);
    await app.query(
      `update outbox_messages set lease_token = $2, locked_until = now() + interval '30 seconds', attempts = attempts + 1 where id = $1`,
      [pending.id, uuid()],
    );
    await app.query(
      "update outbox_messages set published_at = now(), lease_token = null, locked_until = null where id = $1",
      [done.id],
    );
    expect(
      await app.query(
        "delete from outbox_messages where id = $1 returning id",
        [done.id],
      ),
    ).toHaveLength(1);
    await expectSqlError(
      app.query("delete from outbox_messages where id = $1", [pending.id]),
      {
        code: "23001",
        constraint: "outbox_messages_unpublished_not_deletable",
      },
    );
    await app.query(
      `insert into message_failures (consumer_name, message_id, failures) values ('wager-commands', $1, 1)`,
      [`msg-${uuid()}`],
    );
    await app.query(
      `delete from message_failures where message_id like 'msg-%'`,
    );
  },
);

needs("schema")(
  "the migration has no password in it: the role takes the one the migrator is given, and a run without one leaves the role alone",
  async () => {
    const source = readFileSync(
      `${import.meta.dir}/../../../src/database/migrations/0005_roles_and_grants.up.sql`,
      "utf8",
    );
    expect(source.replace(/--.*$/gm, "")).not.toMatch(/password\s+'/i); // no literal password, whatever the comments say

    const { owner } = await schema();
    const verifier = async () =>
      (
        await owner.query<{ v: string }>(
          `select rolpassword as v from pg_authid where rolname = 'wagering_app'`,
        )
      )[0]!.v;
    const before = await verifier();
    const [quiet, given] = [await emptyDatabase(), await emptyDatabase()];
    try {
      await migrate({ databaseUrl: quiet.url, direction: "up" });
      expect(await verifier()).toBe(before); // no password given: nothing was set
      await migrate({
        databaseUrl: given.url,
        direction: "up",
        appRolePassword: APP_ROLE_PASSWORD,
      });
      expect(await verifier()).not.toBe(before); // a new SCRAM verifier (new salt) for the same password
      const app = connectSql(appUrl(given.url));
      try {
        expect(await app.query("select 1 as one")).toEqual([{ one: 1 }]); // and the role still logs in with it
      } finally {
        await app.close();
      }
    } finally {
      await quiet.drop();
      await given.drop();
    }
  },
);
