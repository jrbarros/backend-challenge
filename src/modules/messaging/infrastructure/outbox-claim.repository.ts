// The read side of the outbox for the publisher: it claims events in one statement in autocommit, so nothing holds a transaction open while the
// events are sent, and it records what became of them. A claim is a lease: a token and a time. A publisher that dies leaves a lease that expires,
// and the next one takes the same events: that is all the recovery there is.
import type { Database } from "../../../database/database";

export interface ClaimedEvent {
  id: string;
  aggregateId: string;
  seq: string; // a bigint: a string, so nothing is rounded
  eventType: string;
  payload: unknown; // the envelope of the event, as it was stored
  attempts: number;
}

// The heads: the lowest pending seq of each aggregate, when it is due and not leased (a head that waits or is held holds back its whole
// aggregate: nothing is ever claimed past it), locked with SKIP LOCKED so two claimers never take the same one. They are looked for in two
// places, and in no more than `reach` rows of each, so what a claim reads never depends on how much is pending:
//   - `oldest`: the `reach` oldest pending events. Each is asked whether it is the first of its aggregate. The oldest event of all is always
//     among them, so nothing that waits is ever left behind: this is what serves a backlog of many aggregates, oldest first.
//   - `wallets`: the first `reach` aggregates that have something pending, one index probe each (a loose scan of the index by aggregate). This
//     is what serves a backlog of few aggregates with many events each, where the oldest events are nearly all of them later events of the
//     same few aggregates and give few heads.
// The first version walked the pending events in seq order until it had as many heads as a claim wants. With fewer aggregates than that able to
// give one (few aggregates with a deep backlog, most heads leased by the other publishers, every head waiting while the queue is out) it read
// every pending event on every claim, and the deeper the backlog the slower it was drained: the load run found an outbox that, once behind,
// never caught up.
// The prefix: from each head, the next `maxPerAggregate` pending events of its aggregate in seq order, read through the index of the pending
// events, so the work is the same however deep the backlog of that aggregate is. It is cut at the first event that is not eligible (not due, or
// leased), so a later event never goes before an earlier one that has to wait. The lot is cut to `maxTotal` by seq, which keeps a prefix of
// every aggregate.
// Which index each step reads is fixed by how its condition is written, and must not be left to the statistics (when they were taken with
// nothing pending the planner holds every index of the pending events to be free, and a claim against a backlog took a second and a half):
// `attempts >= 0`, always true, is what lets the walk in seq order use the index by seq, and no other step says it; the lookups by aggregate
// can then only use the index by aggregate; and the rows to lease are found by id, their state checked in a form no partial index answers to.
export const CLAIM_SQL = `
with recursive oldest as (
  select o.id, o.aggregate_id, o.seq,
         (o.next_attempt_at <= now() and (o.locked_until is null or o.locked_until <= now())) as free
    from outbox_messages o
   where o.published_at is null and o.failed_at is null and o.attempts >= 0
   order by o.seq
   limit ?
), wallets as (
  (select p.id, p.aggregate_id, p.seq,
          (p.next_attempt_at <= now() and (p.locked_until is null or p.locked_until <= now())) as free, 1 as n
     from outbox_messages p
    where p.published_at is null and p.failed_at is null
    order by p.aggregate_id, p.seq
    limit 1)
  union all
  select f.id, f.aggregate_id, f.seq, f.free, w.n + 1
    from wallets w
   cross join lateral (
     select p.id, p.aggregate_id, p.seq,
            (p.next_attempt_at <= now() and (p.locked_until is null or p.locked_until <= now())) as free
       from outbox_messages p
      where p.published_at is null and p.failed_at is null and p.aggregate_id > w.aggregate_id
      order by p.aggregate_id, p.seq
      limit 1
   ) f
   where w.n < ?
), candidates as (
  select id from wallets where free
  union
  select o.id from oldest o
   where o.free
     and o.seq = (select min(p.seq) from outbox_messages p where p.aggregate_id = o.aggregate_id and p.published_at is null and p.failed_at is null)
), heads as (
  select o.id, o.aggregate_id
    from outbox_messages o
   where o.id = any(array(select id from candidates)) and coalesce(o.published_at, o.failed_at) is null
     and o.next_attempt_at <= now()
     and (o.locked_until is null or o.locked_until <= now())
   order by o.seq
   limit ?
   for update of o skip locked
), prefix as (
  select p.id, p.aggregate_id, p.seq,
         bool_and(p.next_attempt_at <= now() and (p.locked_until is null or p.locked_until <= now())) over (partition by p.aggregate_id order by p.seq) as eligible
    from heads h
   cross join lateral (
     select q.id, q.aggregate_id, q.seq, q.next_attempt_at, q.locked_until
       from outbox_messages q
      where q.aggregate_id = h.aggregate_id and q.published_at is null and q.failed_at is null
      order by q.seq
      limit ?
   ) p
), chosen as (
  select id from prefix where eligible order by seq limit ?
), claimed as (
  update outbox_messages o
     set lease_token = ?::uuid, locked_until = now() + (? * interval '1 millisecond')
   where o.id = any(array(select id from chosen)) and coalesce(o.published_at, o.failed_at) is null
  returning o.id, o.aggregate_id, o.seq, o.event_type, o.payload, o.attempts
)
select id, aggregate_id, seq::text as seq_text, event_type, payload, attempts from claimed order by aggregate_id, seq`; // (an alias named seq would be what ORDER BY sorts: as text)

export interface ClaimOptions {
  token: string;
  leaseMs: number;
  maxTotal: number;
  maxPerAggregate: number;
}
// How far a claim looks for heads, in oldest events and in aggregates: five times what it takes. A claim leases the heads of up to `maxTotal`
// aggregates, so this leaves a full claim to be found with four other publishers holding theirs; with more, a claim is smaller, never empty
// for long. Measured against 100 000 pending events of 1 500 wallets: 10 ms a claim with five, 16 ms with ten.
const REACH = 5;
// The parameters of CLAIM_SQL, in the order of its placeholders.
export const claimParams = (o: ClaimOptions): (string | number)[] => [
  o.maxTotal * REACH,
  o.maxTotal * REACH,
  o.maxTotal,
  o.maxPerAggregate,
  o.maxTotal,
  o.token,
  o.leaseMs,
];

interface Row {
  id: string;
  aggregate_id: string;
  seq_text: string;
  event_type: string;
  payload: unknown;
  attempts: number;
}

// An array goes in as the text of a Postgres array and is cast: knex would otherwise expand it into a list of parameters.
const uuids = (ids: string[]): string => `{${ids.join(",")}}`;

export class OutboxClaimRepository {
  constructor(private readonly db: Database) {}

  async claim(o: ClaimOptions): Promise<ClaimedEvent[]> {
    const rows = await this.db.query<Row>(CLAIM_SQL, claimParams(o));
    return rows.map((r) => ({
      id: r.id,
      aggregateId: r.aggregate_id,
      seq: r.seq_text,
      eventType: r.event_type,
      payload: r.payload,
      attempts: r.attempts,
    }));
  }

  // The only proof of delivery is what SQS reported as Successful, and a late mark by a slow owner is still true: no token needed.
  async markPublished(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.query(
      "update outbox_messages set published_at = now(), lease_token = null, locked_until = null where id = any(?::uuid[]) and published_at is null returning id",
      [uuids(ids)],
    );
    return rows.length;
  }

  // Tries again later, twice as long for each attempt already made (the exponent stops at 20 so that a long-failing row cannot overflow it),
  // and only for the owner of the lease: an old owner must not reschedule rows that another publisher holds now.
  async scheduleRetry(o: {
    ids: string[];
    token: string;
    baseMs?: number;
    capMs?: number;
  }): Promise<number> {
    if (o.ids.length === 0) return 0;
    const rows = await this.db.query(
      `update outbox_messages
          set attempts = attempts + 1,
              next_attempt_at = now() + (least(? * power(2, least(attempts, 20)), ?) * interval '1 millisecond'),
              lease_token = null, locked_until = null
        where id = any(?::uuid[]) and lease_token = ?::uuid and published_at is null and failed_at is null
        returning id`,
      [o.baseMs ?? 1_000, o.capMs ?? 60_000, uuids(o.ids), o.token],
    );
    return rows.length;
  }

  // A permanent failure of one event (not of the queue): it stops holding back its aggregate. Also only for the owner of the lease.
  async markFailed(o: {
    ids: string[];
    token: string;
    code: string;
  }): Promise<number> {
    if (o.ids.length === 0) return 0;
    const rows = await this.db.query(
      `update outbox_messages set failed_at = now(), failure_code = ?, lease_token = null, locked_until = null
        where id = any(?::uuid[]) and lease_token = ?::uuid and published_at is null and failed_at is null
        returning id`,
      [o.code, uuids(o.ids), o.token],
    );
    return rows.length;
  }
}
