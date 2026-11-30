// Migration 0004: the inbox that deduplicates what the service consumes, the outbox that holds what it must publish, and the failure counter
// of the consumer (DESIGN 6.5, 6.7, 6.8).
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { expectSqlError, useSchemaDb } from "./_db";
import { HASH, insertInbox, insertOutbox } from "./_rows";

const schema = useSchemaDb();
const now = () => new Date().toISOString();

// ----------------------------------------------------------------------------------------------------------------------------- inbox

needs("schema")(
  "inbox: a message id is taken once per consumer, and the claim form answers for it",
  async () => {
    const { owner } = await schema();
    const id = `msg-${uuid()}`;
    await insertInbox(owner, "wager-commands", id);
    await expectSqlError(insertInbox(owner, "wager-commands", id), {
      code: "23505",
      constraint: "inbox_messages_pkey",
    });
    await insertInbox(owner, "another-consumer", id); // the same message id is another message for another consumer
    const claim = (m: string) =>
      owner.query(
        `insert into inbox_messages (consumer_name, message_id, payload_hash) values ('wager-commands', $1, $2) on conflict do nothing returning message_id`,
        [m, HASH],
      );
    expect(await claim(id)).toHaveLength(0);
    expect(await claim(`msg-${uuid()}`)).toHaveLength(1);
  },
);

needs("schema")(
  "inbox: the envelope hash has the version prefix, and the names have a length",
  async () => {
    const { owner } = await schema();
    await expectSqlError(
      insertInbox(owner, "wager-commands", `msg-${uuid()}`, "a".repeat(64)),
      { code: "23514", constraint: "ck_inbox_payload_hash" },
    );
    await expectSqlError(insertInbox(owner, "", `msg-${uuid()}`), {
      code: "23514",
      constraint: "ck_inbox_consumer_name",
    });
    await expectSqlError(
      insertInbox(owner, "wager-commands", "m".repeat(129)),
      { code: "23514", constraint: "ck_inbox_message_id" },
    );
  },
);

// ---------------------------------------------------------------------------------------------------------------------------- outbox

needs("schema")(
  "outbox: seq grows in insertion order across aggregates, and the database assigns it",
  async () => {
    const { owner } = await schema();
    const [a, b] = [uuid(), uuid()];
    const rows = [];
    for (const aggregateId of [a, b, a, b, a])
      rows.push(await insertOutbox(owner, { aggregateId }));
    const ordered = await owner.query<{ id: string }>(
      "select id from outbox_messages where id = any($1::uuid[]) order by seq",
      [rows.map((r) => r.id)],
    );
    expect(ordered.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    await expectSqlError(
      owner.query(
        `insert into outbox_messages (id, aggregate_id, event_type, payload, seq) values ($1, $2, 'X', '{}', 1)`,
        [uuid(), uuid()],
      ),
      { code: "428C9" },
    );
  },
);

needs("schema")(
  "outbox: the payload round-trips as JSON and can be searched as text by the transaction id it mentions",
  async () => {
    const { owner } = await schema();
    const transactionId = uuid();
    const row = await insertOutbox(owner, {
      payload: {
        eventId: "e",
        data: { transactionId, nested: [1, 2, { ok: true }] },
      },
    });
    const [stored] = await owner.query<{
      payload: { data: { transactionId: string; nested: unknown[] } };
    }>("select payload from outbox_messages where id = $1", [row.id]);
    expect(stored!.payload.data.nested).toEqual([1, 2, { ok: true }]);
    expect(
      await owner.query(
        `select 1 from outbox_messages where id = $1 and payload::text like '%' || $2 || '%'`,
        [row.id, transactionId],
      ),
    ).toHaveLength(1);
  },
);

needs("schema")(
  "outbox: an event is published or failed, never both, and attempts are not negative",
  async () => {
    const { owner } = await schema();
    await expectSqlError(
      insertOutbox(owner, { publishedAt: now(), failedAt: now() }),
      { code: "23514", constraint: "ck_outbox_one_outcome" },
    );
    await expectSqlError(insertOutbox(owner, { attempts: -1 }), {
      code: "23514",
      constraint: "ck_outbox_attempts",
    });
    await expectSqlError(insertOutbox(owner, { eventType: "" }), {
      code: "23514",
      constraint: "ck_outbox_event_type",
    });
  },
);

needs("schema")(
  "outbox: an unpublished event cannot be deleted or truncated, a published or failed one can be deleted",
  async () => {
    const { owner } = await schema();
    const pending = await insertOutbox(owner);
    const published = await insertOutbox(owner, { publishedAt: now() });
    const failed = await insertOutbox(owner, { failedAt: now() });
    await expectSqlError(
      owner.query("delete from outbox_messages where id = $1", [pending.id]),
      {
        code: "23001",
        constraint: "outbox_messages_unpublished_not_deletable",
      },
    );
    await expectSqlError(owner.query("truncate outbox_messages"), {
      code: "23001",
      constraint: "outbox_messages_unpublished_not_deletable",
    });
    expect(
      await owner.query(
        "delete from outbox_messages where id = $1 returning id",
        [published.id],
      ),
    ).toHaveLength(1);
    expect(
      await owner.query(
        "delete from outbox_messages where id = $1 returning id",
        [failed.id],
      ),
    ).toHaveLength(1);
    expect(
      await owner.query("select id from outbox_messages where id = $1", [
        pending.id,
      ]),
    ).toHaveLength(1);
  },
);

needs("schema")(
  "outbox: what the event says cannot change, what the publisher keeps about it can",
  async () => {
    const { owner } = await schema();
    const row = await insertOutbox(owner);
    for (const [set, param] of [
      ["payload = $2::jsonb", '{"x":1}'],
      ["event_type = $2", "Other"],
      ["aggregate_id = $2", uuid()],
      ["id = $2", uuid()],
    ] as const) {
      await expectSqlError(
        owner.query(`update outbox_messages set ${set} where id = $1`, [
          row.id,
          param,
        ]),
        { code: "23001", constraint: "outbox_messages_event_immutable" },
      );
    }
    const token = uuid();
    await owner.query(
      `update outbox_messages set attempts = attempts + 1, lease_token = $2, locked_until = now() + interval '30 seconds', next_attempt_at = now() + interval '1 second' where id = $1`,
      [row.id, token],
    );
    await owner.query(
      `update outbox_messages set published_at = now(), lease_token = null, locked_until = null where id = $1`,
      [row.id],
    );
    const [after] = await owner.query<{
      attempts: number;
      published_at: Date | null;
    }>("select attempts, published_at from outbox_messages where id = $1", [
      row.id,
    ]);
    expect([after!.attempts, after!.published_at !== null]).toEqual([1, true]);
  },
);

// ----------------------------------------------------------------------------------------------------------------- message failures

needs("schema")(
  "message failures: one counter per consumer and message, never negative",
  async () => {
    const { owner } = await schema();
    const id = `msg-${uuid()}`;
    await owner.query(
      `insert into message_failures (consumer_name, message_id, failures) values ('wager-commands', $1, 1)`,
      [id],
    );
    await expectSqlError(
      owner.query(
        `insert into message_failures (consumer_name, message_id, failures) values ('wager-commands', $1, 1)`,
        [id],
      ),
      { code: "23505", constraint: "message_failures_pkey" },
    );
    const [bumped] = await owner.query<{ failures: number }>(
      `insert into message_failures (consumer_name, message_id, failures) values ('wager-commands', $1, 1) on conflict (consumer_name, message_id) do update set failures = message_failures.failures + 1, updated_at = now() returning failures`,
      [id],
    );
    expect(bumped!.failures).toBe(2);
    await expectSqlError(
      owner.query(
        `insert into message_failures (consumer_name, message_id, failures) values ('wager-commands', $1, -1)`,
        [`msg-${uuid()}`],
      ),
      { code: "23514", constraint: "ck_failures_count" },
    );
  },
);
