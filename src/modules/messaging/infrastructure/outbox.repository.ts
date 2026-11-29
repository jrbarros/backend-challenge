import type { Tx } from '../../../database/database';
import type { IntegrationEvent } from '../domain/events';
import { OutboxMessage } from '../domain/outbox-message';

// The write side of the outbox: an event is stored in the transaction that caused it, so it exists exactly when that transaction does.
// Publishing is another matter (plan 6).
export class OutboxRepository {
  async insert(tx: Tx, event: IntegrationEvent<unknown>): Promise<void> {
    const message = OutboxMessage.enqueue(event);
    await tx.execute('insert into outbox_messages (id, aggregate_id, event_type, payload) values (?, ?, ?, ?::jsonb)', [message.id, message.aggregateId, message.eventType, JSON.stringify(message.payload)]);
  }
}
