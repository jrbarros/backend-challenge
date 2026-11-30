// The two gauges of the outbox are read from the database on every scrape of /metrics. Found by the load bench in containers: the age of the
// oldest pending event was the minimum of created_at over everything pending, which reads every pending row: 70 to 300 ms against a backlog of
// 200 000 events, on every scrape of every instance, exactly when the database has the least to spare.
import { expect } from "bun:test";
import { OUTBOX_GAUGES_SQL } from "../../../src/modules/observability/metrics";
import { useAppDb } from "../../support/app-db";
import { needs } from "../../support/caps";
import { rolledBack } from "../schema/_rows";

const app = useAppDb();
interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
}

needs("schema", "metrics")(
  "the gauges say how many events are pending and how old the oldest is, and the age is read from one row",
  async () => {
    const { db, owner, url } = await app();
    await owner.query(
      "update outbox_messages set published_at = now() where published_at is null and failed_at is null",
    );
    await owner.query("delete from outbox_messages");
    // the oldest pending event first (two minutes old), then 20 000 more, and a published one that is older than all of them
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload, created_at, published_at) values (gen_random_uuid(), gen_random_uuid(), 'WalletBalanceChanged', '{}', now() - interval '1 hour', now())`,
    );
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload, created_at) values (gen_random_uuid(), gen_random_uuid(), 'WalletBalanceChanged', '{}', now() - interval '2 minutes')`,
    );
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 200)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
    );
    await owner.query("analyze outbox_messages");

    const [row] = await db.query<{ pending: number; lag: number }>(
      OUTBOX_GAUGES_SQL,
    );
    expect(row!.pending).toBe(20_001);
    expect(row!.lag).toBeGreaterThanOrEqual(120);
    expect(row!.lag).toBeLessThan(180);

    const nodes: PlanNode[] = [];
    await rolledBack(url, async (client) => {
      const { rows } = await client.query<{
        "QUERY PLAN": { Plan: PlanNode }[];
      }>(`explain (analyze, format json) ${OUTBOX_GAUGES_SQL}`);
      const walk = (node: PlanNode) => {
        nodes.push(node);
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(rows[0]!["QUERY PLAN"][0]!.Plan);
    });
    // the walk in seq order stops at its first row: that row is the oldest pending event
    const oldest = nodes.filter(
      (n) =>
        n["Index Name"] === "ix_outbox_pending_seq" &&
        (n["Actual Rows"] ?? 0) * (n["Actual Loops"] ?? 1) <= 1,
    );
    expect(oldest).toHaveLength(1);

    // with nothing pending both are zero
    await owner.query(
      "update outbox_messages set published_at = now() where published_at is null",
    );
    expect(
      await db.query<{ pending: number; lag: number }>(OUTBOX_GAUGES_SQL),
    ).toEqual([{ pending: 0, lag: 0 }]);
  },
  60_000,
);
