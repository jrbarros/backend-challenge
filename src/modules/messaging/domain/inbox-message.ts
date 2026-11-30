// The record that a message of a consumer was processed: written in the same transaction as its effect, so a redelivery finds it and does
// nothing. Receipt and processing are one instant because of that.
export interface InboxMessageState {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  processedAt: Date;
}

export class InboxMessage {
  private constructor(
    readonly consumerName: string,
    readonly messageId: string,
    readonly payloadHash: string,
    readonly processedAt: Date,
  ) {}

  static receive(p: {
    consumerName: string;
    messageId: string;
    payloadHash: string;
    now: Date;
  }): InboxMessage {
    return new InboxMessage(p.consumerName, p.messageId, p.payloadHash, p.now);
  }

  static rehydrate(s: InboxMessageState): InboxMessage {
    return new InboxMessage(
      s.consumerName,
      s.messageId,
      s.payloadHash,
      s.processedAt,
    );
  }
}
