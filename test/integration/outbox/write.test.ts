import { afterAll, expect } from "bun:test";
import { Database } from "../../../src/database/database";
import { IntegrationEvent } from "../../../src/modules/messaging/domain/events";
import { OutboxRepository } from "../../../src/modules/messaging/infrastructure/outbox.repository";
import { appUrl } from "../../support/app-role";
import { uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { useSchemaDb } from "../schema/_db";

class Event extends IntegrationEvent<{ ordinal: number }> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;
  constructor(aggregateId: string, ordinal: number) {
    super({
      eventId: uuid(),
      aggregateId,
      correlationId: uuid(),
      occurredAt: new Date(),
      data: { ordinal },
    });
  }
}
const schema = useSchemaDb();
const dbs: Database[] = [];
afterAll(() => Promise.all(dbs.map((db) => db.close())));

needs("outbox")(
  "events of one operation use one INSERT, keep sequence order and roll back together",
  async () => {
    const s = await schema();
    const queries: string[] = [];
    const db = await Database.create({
      databaseUrl: appUrl(s.url),
      poolMax: 2,
      acquireTimeoutMs: 1000,
      lockTimeoutMs: 1000,
      statementTimeoutMs: 3000,
      idleInTransactionTimeoutMs: 5000,
      onQuery: (q) => queries.push(q),
    });
    dbs.push(db);
    const repo = new OutboxRepository();
    const aggregate = uuid();
    const events = [new Event(aggregate, 1), new Event(aggregate, 2)];
    await db.transaction((tx) => repo.insertMany(tx, events));
    expect(
      queries.filter((q) => q.startsWith("insert into outbox_messages")),
    ).toHaveLength(1);
    const rows = await s.owner.query<{ id: string; payload: unknown }>(
      "select id, payload from outbox_messages where aggregate_id = $1 order by seq",
      [aggregate],
    );
    expect(rows.map((r) => r.id)).toEqual(events.map((e) => e.eventId));
    expect(rows.map((r) => r.payload)).toEqual(events.map((e) => e.toJSON()));

    const first = new Event(uuid(), 1);
    await expect(
      db.transaction((tx) => repo.insertMany(tx, [first, events[0]!])),
    ).rejects.toThrow();
    expect(
      await s.owner.query("select id from outbox_messages where id = $1", [
        first.eventId,
      ]),
    ).toEqual([]);
    const before = queries.length;
    await repo.insertMany(
      {
        query: db.query.bind(db),
        execute: async () => {
          throw new Error("empty input must not execute SQL");
        },
      },
      [],
    );
    expect(queries).toHaveLength(before);
  },
);
