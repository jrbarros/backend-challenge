import { type SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";

// The dead letters: what the consumer gives up on, with the reason. The origin is deleted by the caller only after `send` resolves, so a dead
// letter queue that cannot be written leaves the message where it was, and nothing is lost.
export class DeadLetter {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  // The deduplication id is the id of the source message: sent twice (the send worked and the delete of the origin did not), it is one dead letter.
  async send(o: {
    body: string;
    groupId: string;
    sourceMessageId: string;
    errorCode: string;
    receiveCount: number;
  }): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: o.body,
        MessageGroupId: o.groupId,
        MessageDeduplicationId: o.sourceMessageId,
        MessageAttributes: {
          errorCode: { DataType: "String", StringValue: o.errorCode },
          originalMessageId: {
            DataType: "String",
            StringValue: o.sourceMessageId,
          },
          receiveCount: {
            DataType: "Number",
            StringValue: String(o.receiveCount),
          },
        },
      }),
    );
  }
}
