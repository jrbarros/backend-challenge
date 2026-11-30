// The claim of the publisher in SQL (plan 6, task 1): one statement in autocommit that takes the contiguous pending prefix of each aggregate,
// stamps it with a lease, and lets the publisher mark, retry or fail what it sent. Real Postgres, as the runtime role.
import { expect } from "bun:test";
import {
  CLAIM_SQL,
  claimParams,
  OutboxClaimRepository,
} from "../../../src/modules/messaging/infrastructure/outbox-claim.repository";
import { useAppDb } from "../../support/app-db";
import { uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";
import type { SqlClient } from "../../support/sql";
import { rolledBack, withClient } from "../schema/_rows";

const app = useAppDb();
const LEASE = 30_000;
const claimOf = (
  token = uuid(),
  o: { leaseMs?: number; maxTotal?: number; maxPerAggregate?: number } = {},
) => ({
  token,
  leaseMs: o.leaseMs ?? LEASE,
  maxTotal: o.maxTotal ?? 100,
  maxPerAggregate: o.maxPerAggregate ?? 10,
});

// Every test starts from an empty outbox: what is pending is marked published first (the guard allows it), and published rows may be deleted.
async function fresh() {
  const { db, owner, url } = await app();
  await owner.query(
    "update outbox_messages set published_at = now() where published_at is null and failed_at is null",
  );
  await owner.query("delete from outbox_messages");
  return { repo: new OutboxClaimRepository(db), owner, url };
}
// n events of one aggregate, inserted one after the other so that seq grows with the position
async function events(
  owner: SqlClient,
  aggregateId: string,
  n: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = uuid();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) values ($1, $2, 'WalletBalanceChanged', $3::jsonb)`,
      [id, aggregateId, JSON.stringify({ eventId: id, n: i })],
    );
    ids.push(id);
  }
  return ids;
}
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);

needs("schema")(
  "one aggregate with 25 pending events is claimed 10 at a time, in order, and nothing more while the lease lives",
  async () => {
    const { repo, owner } = await fresh();
    const aggregate = uuid();
    const all = await events(owner, aggregate, 25);
    const first = await repo.claim(claimOf());
    expect(idsOf(first)).toEqual(all.slice(0, 10));
    expect(
      first.every(
        (e) =>
          e.aggregateId === aggregate &&
          e.eventType === "WalletBalanceChanged" &&
          e.attempts === 0 &&
          typeof e.seq === "string",
      ),
    ).toBe(true);
    expect(first.map((e) => BigInt(e.seq))).toEqual(
      [...first.map((e) => BigInt(e.seq))].sort((a, b) => Number(a - b)),
    );
    expect(await repo.claim(claimOf())).toEqual([]); // the head is leased: its whole aggregate waits
    expect(await repo.markPublished(idsOf(first))).toBe(10);
    expect(idsOf(await repo.claim(claimOf()))).toEqual(all.slice(10, 20));
  },
);

needs("schema")(
  "thirty aggregates of one event each, with a total of twenty, give twenty events",
  async () => {
    const { repo, owner } = await fresh();
    for (let i = 0; i < 30; i++) await events(owner, uuid(), 1);
    const claimed = await repo.claim(claimOf(uuid(), { maxTotal: 20 }));
    expect([
      claimed.length,
      new Set(claimed.map((e) => e.aggregateId)).size,
    ]).toEqual([20, 20]);
  },
);

needs("schema")(
  "a head in backoff holds back its aggregate, even though the later events are due; other aggregates are not held",
  async () => {
    const { repo, owner } = await fresh();
    const [held, free] = [uuid(), uuid()];
    const heldIds = await events(owner, held, 3);
    const freeIds = await events(owner, free, 2);
    await owner.query(
      `update outbox_messages set next_attempt_at = now() + interval '1 hour' where id = $1`,
      [heldIds[0]],
    );
    expect(idsOf(await repo.claim(claimOf()))).toEqual(freeIds);
  },
);

needs("schema")(
  "a later event that is not due cuts the prefix before it: nothing is sent past an event that has to wait",
  async () => {
    const { repo, owner } = await fresh();
    const ids = await events(owner, uuid(), 5);
    await owner.query(
      `update outbox_messages set next_attempt_at = now() + interval '1 hour' where id = $1`,
      [ids[3]],
    );
    expect(idsOf(await repo.claim(claimOf()))).toEqual(ids.slice(0, 3));
  },
);

needs("schema")(
  "a published event in the middle does not break the prefix: the prefix is of the pending ones",
  async () => {
    const { repo, owner } = await fresh();
    const ids = await events(owner, uuid(), 4);
    await owner.query(
      "update outbox_messages set published_at = now() where id = $1",
      [ids[1]],
    );
    expect(idsOf(await repo.claim(claimOf()))).toEqual([
      ids[0],
      ids[2],
      ids[3],
    ]);
  },
);

needs("schema")(
  "concurrent claimers: eight claims at once over 300 events take no row twice, each row carries the token of its claimer, and each aggregate is a prefix in order",
  async () => {
    const { repo, owner } = await fresh();
    const aggregates = Array.from({ length: 20 }, () => uuid());
    const byAggregate = new Map<string, string[]>();
    for (const a of aggregates) byAggregate.set(a, await events(owner, a, 15));
    const tokens = Array.from({ length: 8 }, () => uuid());
    const results = await Promise.all(
      tokens.map((token) => repo.claim(claimOf(token))),
    );
    const all = results.flat();
    expect(new Set(idsOf(all)).size).toBe(all.length);
    const leased = await owner.query<{ id: string; lease_token: string }>(
      "select id, lease_token from outbox_messages where lease_token is not null",
    );
    const tokenOf = new Map(leased.map((r) => [r.id, r.lease_token]));
    results.forEach((rows, i) =>
      expect(rows.every((e) => tokenOf.get(e.id) === tokens[i])).toBe(true),
    );
    for (const rows of results) {
      for (const [aggregate, ids] of byAggregate) {
        const mine = rows
          .filter((e) => e.aggregateId === aggregate)
          .map((e) => e.id);
        expect(mine).toEqual(ids.slice(0, mine.length)); // a prefix of the aggregate, in order
      }
    }
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all.map((e) => e.aggregateId)).size).toBeLessThanOrEqual(20);
  },
);

needs("schema")(
  "an expired lease is taken over by exactly one claimer, and the old owner can no longer reschedule or fail what it held",
  async () => {
    const { repo, owner } = await fresh();
    const ids = await events(owner, uuid(), 3);
    const [old, next, other] = [uuid(), uuid(), uuid()];
    expect(idsOf(await repo.claim(claimOf(old, { leaseMs: 300 })))).toEqual(
      ids,
    );
    const taken = await pollUntil(
      async () => {
        const rows = await repo.claim(claimOf(next));
        return rows.length ? rows : undefined;
      },
      {
        timeoutMs: 5_000,
        intervalMs: 50,
        description:
          "the lease to expire and the second claimer to take the rows",
      },
    );
    expect(idsOf(taken)).toEqual(ids);
    expect(await repo.claim(claimOf(other))).toEqual([]); // and nobody else, while the new lease lives
    expect(await repo.scheduleRetry({ ids, token: old })).toBe(0);
    expect(await repo.markFailed({ ids, token: old, code: "X" })).toBe(0);
    expect(
      (
        await owner.query<{ lease_token: string }>(
          "select distinct lease_token from outbox_messages where id = any($1)",
          [ids],
        )
      ).map((r) => r.lease_token),
    ).toEqual([next]);
  },
);

needs("schema")(
  "markPublished is idempotent and needs no token: a late mark by a slow owner is still true",
  async () => {
    const { repo, owner } = await fresh();
    const ids = await events(owner, uuid(), 3);
    await repo.claim(claimOf(uuid(), { leaseMs: 100 }));
    await Bun.sleep(150);
    await repo.claim(claimOf()); // another owner holds them now
    expect(await repo.markPublished(ids)).toBe(3);
    expect(await repo.markPublished(ids)).toBe(0);
    const rows = await owner.query<{
      published_at: Date | null;
      lease_token: string | null;
      locked_until: Date | null;
    }>(
      "select published_at, lease_token, locked_until from outbox_messages where id = any($1)",
      [ids],
    );
    expect(
      rows.every(
        (r) =>
          r.published_at !== null &&
          r.lease_token === null &&
          r.locked_until === null,
      ),
    ).toBe(true);
  },
);

needs("schema")(
  "scheduleRetry waits twice as long for each attempt already made, to a ceiling of a minute, clears the lease and counts the attempt",
  async () => {
    const { repo, owner } = await fresh();
    const ids: string[] = [];
    for (const attempts of [0, 1, 3, 10, 5000]) {
      const [id] = await events(owner, uuid(), 1);
      await owner.query(
        "update outbox_messages set attempts = $2 where id = $1",
        [id, attempts],
      );
      ids.push(id!);
    }
    const token = uuid();
    expect((await repo.claim(claimOf(token))).length).toBe(5);
    expect(await repo.scheduleRetry({ ids, token })).toBe(5);
    const rows = await owner.query<{
      id: string;
      attempts: number;
      wait: number;
      lease_token: string | null;
      locked_until: Date | null;
    }>(
      "select id, attempts, extract(epoch from next_attempt_at - now())::float8 as wait, lease_token, locked_until from outbox_messages where id = any($1)",
      [ids],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const expected = [
      [1, 1],
      [2, 2],
      [4, 8],
      [11, 60],
      [5001, 60],
    ] as const; // [attempts after, seconds to wait]
    ids.forEach((id, i) => {
      const row = byId.get(id)!;
      expect(row.attempts).toBe(expected[i]![0]);
      expect(Math.abs(row.wait - expected[i]![1])).toBeLessThan(1.5);
      expect([row.lease_token, row.locked_until]).toEqual([null, null]);
    });
    expect(await repo.claim(claimOf())).toEqual([]); // all of them are waiting
  },
);

needs("schema")(
  "markFailed stores the code, clears the lease and releases the aggregate: the next event can be claimed",
  async () => {
    const { repo, owner } = await fresh();
    const ids = await events(owner, uuid(), 3);
    const token = uuid();
    const claimed = await repo.claim(claimOf(token, { maxPerAggregate: 1 }));
    expect(idsOf(claimed)).toEqual([ids[0]!]);
    expect(
      await repo.markFailed({ ids: [ids[0]!], token, code: "EVENT_TOO_LARGE" }),
    ).toBe(1);
    const [row] = await owner.query<{
      failed_at: Date | null;
      failure_code: string;
      lease_token: string | null;
    }>(
      "select failed_at, failure_code, lease_token from outbox_messages where id = $1",
      [ids[0]],
    );
    expect([
      row!.failed_at !== null,
      row!.failure_code,
      row!.lease_token,
    ]).toEqual([true, "EVENT_TOO_LARGE", null]);
    expect(idsOf(await repo.claim(claimOf()))).toEqual([ids[1]!, ids[2]!]);
  },
);

needs("schema")(
  "the claim never takes an event of a transaction that has not committed",
  async () => {
    const { repo, url } = await fresh();
    const id = uuid();
    await withClient(url, async (client) => {
      await client.query("begin");
      await client.query(
        `insert into outbox_messages (id, aggregate_id, event_type, payload) values ($1, $2, 'WalletBalanceChanged', '{}'::jsonb)`,
        [id, uuid()],
      );
      expect(await repo.claim(claimOf())).toEqual([]);
      await client.query("commit");
    });
    expect(idsOf(await repo.claim(claimOf()))).toEqual([id]);
  },
);

// The indexes a statement's plan reads, by name: what the two tests below hold the claim to.
// The statement of a claim with its parameters written in, for EXPLAIN.
function claimStatement(): string {
  let at = 0;
  const literals = claimParams(claimOf()).map((value) =>
    typeof value === "number" ? String(value) : `'${value}'`,
  );
  return CLAIM_SQL.replace(/\?/g, () => literals[at++]!);
}
async function indexesOfClaim(owner: SqlClient): Promise<string[]> {
  const [explained] = await owner.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
    `explain (format json) ${claimStatement()}`,
  );
  const names: string[] = [];
  const walk = (node: PlanNode) => {
    if (node["Node Type"] === "Seq Scan")
      names.push(`seq scan of ${node["Relation Name"]}`);
    if (node["Index Name"]) names.push(node["Index Name"]);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(explained!["QUERY PLAN"][0]!.Plan);
  return names.sort();
}
interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}
// What a claim reads of the table, in rows: every scan of outbox_messages in its plan, what it gave and what its filter threw away, each time it
// ran. The claim is executed for the count, in a transaction that is rolled back: it leases nothing.
const rowsReadByClaim = (url: string): Promise<number> =>
  rolledBack(url, async (client) => {
    const { rows } = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      `explain (analyze, format json) ${claimStatement()}`,
    );
    let read = 0;
    const walk = (node: PlanNode) => {
      if (node["Relation Name"] === "outbox_messages")
        read +=
          ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
          (node["Actual Loops"] ?? 1);
      for (const child of node.Plans ?? []) walk(child);
    };
    walk(rows[0]!["QUERY PLAN"][0]!.Plan);
    return read;
  });
// The oldest events through the index by seq, once. Through the index by wallet: the first wallet with something pending and each next one (the
// loose scan), whether an old event is the first of its wallet, and the next events of each head. By id: the heads to lock and the rows to lease.
const PINNED = [
  "ix_outbox_pending",
  "ix_outbox_pending",
  "ix_outbox_pending",
  "ix_outbox_pending",
  "ix_outbox_pending_seq",
  "outbox_messages_pkey",
  "outbox_messages_pkey",
];

// Found by the load run: a claim took longer the deeper the backlog was, because it sorted every pending event of the wallets it picked.
needs("schema")(
  "the claim reads of each wallet only what it may take: with 20 000 pending events of one wallet it takes ten of them, through the index by wallet",
  async () => {
    const { repo, owner } = await fresh();
    const hot = uuid();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), $1, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
      [hot],
    );
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 200)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 1000) g`,
    );
    await owner.query("analyze outbox_messages");
    expect(await indexesOfClaim(owner)).toEqual(PINNED);
    const claimed = await repo.claim(claimOf());
    expect(claimed.filter((e) => e.aggregateId === hot)).toHaveLength(10);
    expect(claimed).toHaveLength(100);
  },
  60_000,
);

// Found by the load run, and what made the outbox fall behind in it. While the publishers keep up, nothing is pending when the statistics are
// taken, and the planner then holds the two indexes of the pending events (by seq, by wallet) to be equally free: it walked the one by seq for
// the lookups by wallet, and a claim against a backlog took a second and a half instead of four milliseconds, exactly when it had to be fast.
needs("schema")(
  "the plan of a claim does not follow the statistics: taken when nothing was pending, they leave every lookup by wallet on the index by wallet",
  async () => {
    const { repo, owner } = await fresh();
    await owner.query(
      "alter table outbox_messages set (autovacuum_enabled = false)",
    ); // the statistics stay what this test makes them
    try {
      await owner.query(
        `insert into outbox_messages (id, aggregate_id, event_type, payload, published_at) select gen_random_uuid(), md5((g % 500)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g), now() from generate_series(1, 100000) g`,
      );
      await owner.query("analyze outbox_messages"); // a history of published events, and nothing pending
      await owner.query(
        `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 500)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
      );
      expect(await indexesOfClaim(owner)).toEqual(PINNED); // then a backlog the statistics know nothing about
      expect(await repo.claim(claimOf())).toHaveLength(100);
    } finally {
      await owner.query(
        "alter table outbox_messages reset (autovacuum_enabled)",
      );
    }
  },
  120_000,
);

// Found by the sixth load run: once the outbox was behind it never caught up. The walk that finds the heads stopped only when it had the hundred
// heads a claim wants. With fewer wallets than that able to give one it read every pending event, on every claim (221 ms against 100 000
// pending events of 50 wallets), and that is the usual state of a backlog: few wallets with many events each, most heads leased by the other
// publishers, or every head waiting while the queue is out. The deeper the backlog, the slower it was drained.
const BOUND = 6_000; // rows: what a claim of a hundred events may read, whatever is pending (the unbounded walk read more than 20 000 here)
needs("schema")(
  "what a claim reads does not grow with the backlog: 20 000 pending events of 50 wallets",
  async () => {
    const { repo, owner, url } = await fresh();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 50)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
    );
    await owner.query("analyze outbox_messages");
    expect(await rowsReadByClaim(url)).toBeLessThan(BOUND);
    const claimed = await repo.claim(claimOf());
    expect([
      claimed.length,
      new Set(claimed.map((e) => e.aggregateId)).size,
    ]).toEqual([100, 50]); // the two oldest events of every wallet
  },
  60_000,
);

needs("schema")(
  "what a claim reads does not grow with the backlog: every head waiting for its next attempt, as when the queue is out",
  async () => {
    const { repo, owner, url } = await fresh();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 500)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
    );
    await owner.query(
      `update outbox_messages set next_attempt_at = now() + interval '1 hour'`,
    );
    await owner.query("analyze outbox_messages");
    expect(await rowsReadByClaim(url)).toBeLessThan(BOUND);
    expect(await repo.claim(claimOf())).toEqual([]);
  },
  60_000,
);

needs("schema")(
  "what a claim reads does not grow with the backlog: most heads leased by other publishers",
  async () => {
    const { repo, owner, url } = await fresh();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select gen_random_uuid(), md5((g % 200)::text)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 20000) g`,
    );
    await owner.query(
      `update outbox_messages set lease_token = gen_random_uuid(), locked_until = now() + interval '1 hour' where seq in (select min(seq) from outbox_messages group by aggregate_id order by 1 limit 150)`,
    );
    await owner.query("analyze outbox_messages");
    expect(await rowsReadByClaim(url)).toBeLessThan(BOUND);
    const claimed = await repo.claim(claimOf());
    expect([
      claimed.length,
      new Set(claimed.map((e) => e.aggregateId)).size,
    ]).toEqual([100, 50]); // of the fifty wallets nobody holds
  },
  60_000,
);

// The bound is on what a claim looks at, never on who is served: the oldest events are always looked at, so no wallet is left behind however many
// wait (here more wallets than a claim looks at in either of its two ways).
needs("schema")(
  "with more wallets waiting than a claim looks at, the oldest events still go first",
  async () => {
    const { repo, owner } = await fresh();
    await owner.query(
      `insert into outbox_messages (id, aggregate_id, event_type, payload) select md5('event' || g)::uuid, md5('wallet' || g)::uuid, 'WalletBalanceChanged', jsonb_build_object('n', g) from generate_series(1, 2500) g order by g`,
    );
    const oldest = (
      await owner.query<{ id: string }>(
        "select id from outbox_messages order by seq limit 100",
      )
    ).map((r) => r.id);
    const claimed = await repo.claim(claimOf());
    expect(idsOf(claimed).sort()).toEqual([...oldest].sort());
    expect(await repo.markPublished(idsOf(claimed))).toBe(100);
    const next = (
      await owner.query<{ id: string }>(
        "select id from outbox_messages where published_at is null order by seq limit 100",
      )
    ).map((r) => r.id);
    expect(idsOf(await repo.claim(claimOf())).sort()).toEqual([...next].sort());
  },
  60_000,
);
