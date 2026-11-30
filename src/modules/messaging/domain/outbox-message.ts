// An event waiting to be published. What it says is fixed when it is written; its delivery state (attempts, lease, published, failed) is
// moved by SQL under the publisher's lease (plan 6), so this object only reads it: the transitions of the spec's skeleton (markPublished,
// scheduleRetry) are updates in the database, where the lease token can be checked atomically.
import type { EventEnvelope, IntegrationEvent } from "./events";

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: EventEnvelope;
  attempts: number;
  publishedAt?: Date;
  failedAt?: Date;
}

export class OutboxMessage {
  private constructor(
    readonly id: string,
    readonly aggregateId: string,
    readonly eventType: string,
    readonly payload: EventEnvelope,
    readonly attempts: number,
    readonly publishedAt?: Date,
    readonly failedAt?: Date,
  ) {}

  // The id of the row is the id of the event: it is also the deduplication id of the events queue.
  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      event.toJSON(),
      0,
    );
  }

  static rehydrate(s: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      s.id,
      s.aggregateId,
      s.eventType,
      s.payload,
      s.attempts,
      s.publishedAt,
      s.failedAt,
    );
  }

  isPending(): boolean {
    return this.publishedAt === undefined && this.failedAt === undefined;
  }
}
