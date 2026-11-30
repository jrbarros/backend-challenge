// Retention (plan 6, task 5): old published events, old inbox rows and old failure counts are deleted in small batches, and an event that was
// not published is never touched, however old. The tests write rows with old timestamps as the owner and purge as the runtime role.
import { expect } from "bun:test";
import { RetentionRepository } from "../../../src/modules/messaging/infrastructure/retention.repository";
import { useAppDb } from "../../support/app-db";
import { uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import type { SqlClient } from "../../support/sql";
import { HASH, withClient } from "../schema/_rows";

const app = useAppDb();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function fresh() {
  const { db, owner, queries, url } = await app();
  await owner.query(
    "update outbox_messages set published_at = now() where published_at is null and failed_at is null",
  );
  await owner.query("delete from outbox_messages");
  await owner.query("delete from inbox_messages");
  await owner.query("delete from message_failures");
  return { repo: new RetentionRepository(db), owner, queries, url };
}
// rows of the outbox in a given state, `ageHours` old
async function events(
  owner: SqlClient,
  n: number,
  o: { state: "published" | "failed" | "pending"; ageHours: number },
): Promise<string[]> {
  const ids: string[] = [];
  const stamp = `now() - interval '${o.ageHours} hours'`;
  for (let i = 0; i < n; i++) {
    const id = uuid();
    ids.push(id);
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload, published_at, failed_at, failure_code) values ($1, $2, 'X', '{}'::jsonb, ${o.state === "published" ? stamp : "null"}, ${o.state === "failed" ? stamp : "null"}, ${o.state === "failed" ? `'EVENT_TOO_LARGE'` : "null"})`,
      [id, uuid()],
    );
  }
  return ids;
}
const exist = async (owner: SqlClient, ids: string[]) =>
  (
    await owner.query<{ id: string }>(
      "select id from outbox_messages where id = any($1)",
      [ids],
    )
  )
    .map((r) => r.id)
    .sort();

needs("schema")(
  "published events older than the limit go and newer ones stay; a failed one goes by its own age",
  async () => {
    const { repo, owner } = await fresh();
    const [old, recent] = [
      await events(owner, 5, { state: "published", ageHours: 100 }),
      await events(owner, 5, { state: "published", ageHours: 10 }),
    ];
    const [oldFailed, recentFailed] = [
      await events(owner, 2, { state: "failed", ageHours: 100 }),
      await events(owner, 2, { state: "failed", ageHours: 1 }),
    ];
    expect(
      await repo.purgeOutbox({ olderThanMs: 72 * HOUR, batch: 1000 }),
    ).toBe(7);
    expect(await exist(owner, [...old, ...oldFailed])).toEqual([]);
    expect(await exist(owner, [...recent, ...recentFailed])).toEqual(
      [...recent, ...recentFailed].sort(),
    );
  },
);

needs("schema")(
  "an event that was not published stays, however old: the purge never selects it, so it never meets the trigger that would refuse it",
  async () => {
    const { repo, owner } = await fresh();
    const pending = await events(owner, 3, {
      state: "pending",
      ageHours: 1_000,
    });
    await owner.query(
      `update outbox_messages set created_at = now() - interval '1000 hours' where id = any($1)`,
      [pending],
    );
    await events(owner, 2, { state: "published", ageHours: 100 });
    expect(
      await repo.purgeOutbox({ olderThanMs: 72 * HOUR, batch: 1000 }),
    ).toBe(2); // no error from the guard: the rows were never asked for
    expect(await exist(owner, pending)).toEqual([...pending].sort());
    // and the guard is what it is: the owner is refused the same delete
    await expect(
      owner.query("delete from outbox_messages where id = $1", [pending[0]]),
    ).rejects.toThrow(/not published/);
  },
);

needs("schema")(
  "2500 old rows are deleted in batches of 1000: three statements, the last one short",
  async () => {
    const { repo, owner, queries } = await fresh();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload, published_at) select gen_random_uuid(), gen_random_uuid(), 'X', '{}'::jsonb, now() - interval '100 hours' from generate_series(1, 2500)`,
    );
    const before = queries.length;
    expect(
      await repo.purgeOutbox({ olderThanMs: 72 * HOUR, batch: 1000 }),
    ).toBe(2500);
    const deletes = queries
      .slice(before)
      .filter((sql) => /^\s*delete from outbox_messages/i.test(sql));
    expect(deletes.length).toBe(3);
    expect(
      (
        await owner.query<{ n: number }>(
          "select count(*)::int as n from outbox_messages",
        )
      )[0]!.n,
    ).toBe(0);
  },
);

needs("schema")(
  "inbox rows and failure counts go by their own ages",
  async () => {
    const { repo, owner } = await fresh();
    for (const [name, days] of [
      ["old", 10],
      ["recent", 2],
    ] as const) {
      await owner.query(
        `insert into inbox_messages (consumer_name, message_id, payload_hash, processed_at) values ('wager-commands', $1, $2, now() - ($3 * interval '1 day'))`,
        [`${name}-1`, HASH, days],
      );
      await owner.query(
        `insert into message_failures (consumer_name, message_id, failures, updated_at) values ('wager-commands', $1, 3, now() - ($2 * interval '1 day'))`,
        [`${name}-1`, days],
      );
    }
    expect(await repo.purgeInbox({ olderThanMs: 7 * DAY, batch: 1000 })).toBe(
      1,
    );
    expect(
      await repo.purgeFailures({ olderThanMs: 7 * DAY, batch: 1000 }),
    ).toBe(1);
    expect(
      (
        await owner.query<{ message_id: string }>(
          "select message_id from inbox_messages",
        )
      ).map((r) => r.message_id),
    ).toEqual(["recent-1"]);
    expect(
      (
        await owner.query<{ message_id: string }>(
          "select message_id from message_failures",
        )
      ).map((r) => r.message_id),
    ).toEqual(["recent-1"]);
  },
);

needs("schema")(
  "a purge does not wait for a row that someone holds: it skips it, and takes it the next time",
  async () => {
    const { repo, owner, url } = await fresh();
    const [held, free] = await events(owner, 2, {
      state: "published",
      ageHours: 100,
    });
    await withClient(url, async (client) => {
      await client.query("begin");
      await client.query(
        "select id from outbox_messages where id = $1 for update",
        [held],
      );
      const started = performance.now();
      expect(
        await repo.purgeOutbox({ olderThanMs: 72 * HOUR, batch: 1000 }),
      ).toBe(1);
      expect(performance.now() - started).toBeLessThan(1_000); // it did not queue behind the lock
      expect(await exist(owner, [held, free])).toEqual([held]);
      await client.query("rollback");
    });
    expect(
      await repo.purgeOutbox({ olderThanMs: 72 * HOUR, batch: 1000 }),
    ).toBe(1);
  },
);
