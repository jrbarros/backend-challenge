// One call to the events queue: up to ten events, of one aggregate or of several, each in the message group of its own aggregate and in the order
// it was given. What SQS says about each of them is all that is known: `Successful` is the only proof of delivery, and anything else is not
// delivered, so it is tried again, unless it is the event itself that cannot ever be sent.
import {
  SendMessageBatchCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { ClaimedEvent } from "../infrastructure/outbox-claim.repository";

export interface SendOutcome {
  successful: string[]; // ids of the events SQS accepted
  retry: string[]; // ids to try again later: failed, absent from the answer, or not sent because the call failed
  permanent: { id: string; code: string }[]; // ids that will never be accepted as they are, with why
}

const MAX_BODY_BYTES = 262_144; // the limit of a message of SQS
// What says "too many requests", not "this request is wrong": it is tried again whoever's fault SQS calls it.
const THROTTLING = new Set([
  "RequestThrottled",
  "ThrottlingException",
  "ServiceUnavailable",
  "Throttling",
]);

const codeOf = (error: unknown): string => {
  const e = error as { Code?: string; name?: string } | null;
  return e?.Code ?? e?.name ?? "UnknownError";
};
// A request that SQS refused because of what it says (too long, a bad parameter), and not because of a load or a failure on its side.
const isSenderFault = (error: unknown): boolean =>
  (error as { $fault?: string } | null)?.$fault === "client" &&
  !THROTTLING.has(codeOf(error)) &&
  codeOf(error) !== "TimeoutError";

export class BatchSender {
  constructor(
    private readonly client: Pick<SQSClient, "send">,
    private readonly queueUrl: string,
  ) {}

  async send(events: ClaimedEvent[]): Promise<SendOutcome> {
    const outcome: SendOutcome = { successful: [], retry: [], permanent: [] };
    const sendable: { event: ClaimedEvent; body: string }[] = [];
    for (const event of events) {
      const body = JSON.stringify(event.payload);
      // measured in bytes, as SQS measures it, and before any call: such an event would be refused for ever and must not hold its wallet back
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES)
        outcome.permanent.push({ id: event.id, code: "EVENT_TOO_LARGE" });
      else sendable.push({ event, body });
    }
    if (sendable.length === 0) return outcome;

    try {
      const answer = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: sendable.map(({ event, body }, i) => ({
            Id: String(i),
            MessageBody: body,
            MessageGroupId: event.aggregateId,
            MessageDeduplicationId: event.id,
          })),
        }),
      );
      const said = new Set<string>();
      for (const entry of answer.Successful ?? []) {
        said.add(entry.Id!);
        outcome.successful.push(sendable[Number(entry.Id)]!.event.id);
      }
      for (const entry of answer.Failed ?? []) {
        said.add(entry.Id!);
        const id = sendable[Number(entry.Id)]!.event.id;
        if (entry.SenderFault && !THROTTLING.has(entry.Code ?? ""))
          outcome.permanent.push({ id, code: entry.Code ?? "SenderFault" });
        else outcome.retry.push(id);
      }
      // an entry the answer does not mention was not accepted as far as anyone knows
      sendable.forEach(({ event }, i) => {
        if (!said.has(String(i))) outcome.retry.push(event.id);
      });
    } catch (error) {
      if (isSenderFault(error)) await this.oneByOne(sendable, outcome);
      else outcome.retry.push(...sendable.map(({ event }) => event.id)); // a timeout, a connection, a 5xx, a throttle: nothing is known to have been accepted
    }
    return outcome;
  }

  // The request as a whole was refused for what it said: find which event is the offender by sending them alone, in order. A transient failure
  // holds back the rest of its own aggregate (what is left of it stays for the next claim, in order: nothing is sent past an event that has to
  // wait) and nothing of another.
  private async oneByOne(
    sendable: { event: ClaimedEvent; body: string }[],
    outcome: SendOutcome,
  ): Promise<void> {
    const held = new Set<string>();
    for (const { event, body } of sendable) {
      if (held.has(event.aggregateId)) {
        outcome.retry.push(event.id);
        continue;
      }
      try {
        await this.client.send(
          new SendMessageCommand({
            QueueUrl: this.queueUrl,
            MessageBody: body,
            MessageGroupId: event.aggregateId,
            MessageDeduplicationId: event.id,
          }),
        );
        outcome.successful.push(event.id);
      } catch (error) {
        if (isSenderFault(error)) {
          outcome.permanent.push({ id: event.id, code: codeOf(error) });
          continue;
        }
        held.add(event.aggregateId);
        outcome.retry.push(event.id);
      }
    }
  }
}
