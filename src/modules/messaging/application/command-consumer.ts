// The consumer of the commands queue (README section 10, DESIGN 6.7). The same use case as HTTP, behind the inbox, and acknowledged only after
// the commit. Each instance runs a few receive loops; a batch is split by message group (the wallet): the groups run in parallel and the
// messages of a group one after the other, so one wallet never waits for another and one wallet never gets out of order.
//
// How a message ends (consumer-errors.ts says which class a failure is):
//   applied or answered   DeleteMessage, after the commit (the hook crash_after_commit_before_ack sits between the two)
//   business answer       DeleteMessage
//   permanent             SendMessage to the dead letters, then DeleteMessage; if the send fails the origin stays and comes back
//   transient             ChangeMessageVisibility to a backoff, for this message and for every later message of its group in the batch (the
//                         tail goes back with the head, so the group keeps its order); with the breaker open, visibility 0 for what is left.
//                         It is not counted: a lock, a busy wallet, a database that went away or a handler that hung say nothing about the message
//   unknown               the same, but counted in message_failures; at MESSAGE_MAX_FAILURES the message is dead-lettered as TRANSIENT_EXHAUSTED,
//                         and no FAILED row is written (that would pin its key at 500 and block a redrive after the fix)
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { Config } from "../../../config/config";
import type { CircuitBreaker } from "../../../database/circuit-breaker";
import type { Database } from "../../../database/database";
import { transientBackoffSeconds } from "../../../shared/domain/retry-policy";
import type { FaultInjector } from "../../../shared/fault-injector";
import { log } from "../../../shared/logger";
import type { MessageFailuresRepository } from "../infrastructure/message-failures.repository";
import type { AppMetrics } from "../../observability/metrics";
import type {
  ProcessWagerTransaction,
  SubmitResult,
} from "../../wagering/application/process-wager-transaction";
import { type CommandMessage, parseCommandMessage } from "./command-message";
import { classifyConsumerError, HandlerTimeoutError } from "./consumer-errors";
import type { DeadLetter } from "./dead-letter";

export const CONSUMER_NAME = "wager-commands";
const RECEIVE_BACKOFF_MIN_MS = 200;
const RECEIVE_BACKOFF_MAX_MS = 5_000;

export interface ConsumerDeps {
  config: Config;
  sqs: SQSClient;
  useCase: ProcessWagerTransaction;
  breaker: CircuitBreaker;
  faults: FaultInjector;
  metrics: AppMetrics;
  deadLetter: DeadLetter;
  db: Database; // for the counts of failures, which are written apart from the work of the message
  failures: MessageFailuresRepository;
}

// A long poll that ends before a shutdown has to give up on it: the receive is never aborted (an aborted receive can hide delivered messages
// until their visibility ends), so the wait is at most half the grace, and at least a second (zero would be a poll that never waits).
export const longPollSeconds = (config: Config): number =>
  Math.max(
    1,
    Math.min(
      config.timings.sqsLongPollS,
      Math.floor(config.timings.shutdownGraceMs / 2_000),
    ),
  );

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

const receiveCount = (m: Message): number =>
  Number(m.Attributes?.ApproximateReceiveCount ?? 1);

export class CommandConsumer {
  private readonly stopping = new AbortController();
  private readonly loops: Promise<void>[] = [];
  private readonly queueUrl: string;

  constructor(private readonly d: ConsumerDeps) {
    this.queueUrl = d.config.sqs.commandQueueUrl!; // the configuration refuses the consumer role without it
  }

  start(): void {
    if (this.loops.length > 0) return;
    for (let i = 0; i < this.d.config.timings.consumerConcurrency; i++)
      this.loops.push(this.loop());
  }

  // Stops receiving and lets what is being handled finish. A batch that was received while stopping is given back untouched.
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled(this.loops);
  }

  private async loop(): Promise<void> {
    const signal = this.stopping.signal;
    let backoffMs = 0;
    while (!signal.aborted) {
      try {
        await this.d.breaker.whenClosed(signal); // nothing is received while the database is out
      } catch {
        return; // stopping
      }
      let batch: Message[];
      try {
        batch = await this.receive();
        backoffMs = 0;
      } catch {
        if (signal.aborted) return;
        // a failing receive (the queue is out, the network is out) is waited out with a growing pause, never retried in a tight loop
        backoffMs =
          backoffMs === 0
            ? RECEIVE_BACKOFF_MIN_MS
            : Math.min(backoffMs * 2, RECEIVE_BACKOFF_MAX_MS);
        this.d.metrics.consumerReceiveErrors.inc();
        log.warn({ event: "consumer_receive_failed", durationMs: backoffMs });
        await sleep(backoffMs, signal);
        continue;
      }
      if (signal.aborted) {
        await this.release(batch);
        return;
      }
      try {
        await this.handleBatch(batch);
      } catch (error) {
        // handleBatch settles every message by itself; this is a bug, and the messages come back when their visibility ends
        log.error({
          event: "consumer_batch_failed",
          errorCode: error instanceof Error ? error.name : "UNKNOWN",
        });
      }
    }
  }

  private async receive(): Promise<Message[]> {
    const waitS = longPollSeconds(this.d.config);
    const out = await this.d.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: waitS,
        VisibilityTimeout: this.d.config.timings.sqsVisibilityTimeoutS,
        MessageSystemAttributeNames: ["All"],
      }),
      { abortSignal: AbortSignal.timeout((waitS + 10) * 1_000) }, // a queue that never answers must not hold the loop for ever
    );
    return out.Messages ?? [];
  }

  private async handleBatch(batch: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of batch) {
      const group = message.Attributes?.MessageGroupId ?? message.MessageId!;
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }
    await Promise.all(
      [...groups.values()].map((messages) => this.handleGroup(messages)),
    );
  }

  private async handleGroup(messages: Message[]): Promise<void> {
    for (const [i, message] of messages.entries()) {
      if (this.stopping.signal.aborted || this.d.breaker.state !== "closed") {
        await this.release(messages.slice(i)); // stopping, or the database is out: what was not started is given back at once, with no attempt spent
        return;
      }
      if (i > 0) await this.refresh(message); // the batch is handled in sequence, so the clock of each message starts when its turn does
      if ((await this.handleMessage(message, messages.slice(i + 1))) === "stop")
        return;
    }
  }

  private async handleMessage(
    message: Message,
    tail: Message[],
  ): Promise<"continue" | "stop"> {
    let command: CommandMessage;
    try {
      command = parseCommandMessage(message.Body ?? "");
    } catch (error) {
      return this.settleFailure(message, tail, error); // a body that cannot be read is permanent, and has no message id to count against
    }
    let result: SubmitResult;
    try {
      result = await this.runHandler(command);
    } catch (error) {
      return this.settleFailure(message, tail, error, command.messageId);
    }
    this.d.faults.hit("crash_after_commit_before_ack"); // the commit is done and the message is not yet deleted: the redelivery is a duplicate
    this.d.metrics.consumerMessages.inc({
      outcome: result.idempotentReplay
        ? "duplicate"
        : result.status.toLowerCase(),
    });
    if (receiveCount(message) > 1) await this.forgetFailures(command.messageId); // it failed before and worked now: the count is of no use any more
    await this.ack(message);
    return "continue";
  }

  // The use case, with a limit of its own below the visibility of the message: past it the message goes back, and the handler, which may still
  // commit, meets its own redelivery at the inbox.
  private async runHandler({
    messageId,
    cmd,
    envelopeHash,
  }: CommandMessage): Promise<SubmitResult> {
    const limitMs = this.d.config.timings.handlerTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HandlerTimeoutError(limitMs)),
        limitMs,
      );
    });
    try {
      return await Promise.race([
        this.d.useCase.execute(cmd, {
          correlationId: messageId,
          source: {
            type: "SQS",
            consumerName: CONSUMER_NAME,
            messageId,
            envelopeHash,
          },
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // One place decides what a failure does to the message and to the rest of its group.
  private async settleFailure(
    message: Message,
    tail: Message[],
    error: unknown,
    messageId?: string,
  ): Promise<"continue" | "stop"> {
    const { class: failureClass, errorCode } = classifyConsumerError(error);
    log.warn({
      event: "consumer_message_failed",
      messageId: message.MessageId,
      errorCode,
      attempt: receiveCount(message),
    });
    if (failureClass === "BUSINESS") {
      this.d.metrics.consumerMessages.inc({ outcome: errorCode.toLowerCase() });
      await this.ack(message);
      return "continue";
    }
    // what the next delivery will wait: the receive count for what the world did, the count of failures for what nobody explained
    let attempts = receiveCount(message);
    if (
      failureClass === "PERMANENT" &&
      (await this.deadLetter(message, errorCode))
    )
      return "continue";
    // (the dead letters could not be written: the message stays, with its tail, and the whole group comes back later)
    if (error instanceof HandlerTimeoutError) await this.d.breaker.probeNow(); // the database may be frozen: a failed probe opens the breaker
    if (failureClass === "UNKNOWN" && messageId !== undefined) {
      const failures = await this.countFailure(messageId);
      if (failures !== undefined) {
        if (
          failures >= this.d.config.timings.messageMaxFailures &&
          (await this.deadLetter(message, "TRANSIENT_EXHAUSTED"))
        ) {
          await this.forgetFailures(messageId);
          return "continue";
        }
        attempts = failures;
      }
    }
    if (this.d.breaker.state !== "closed")
      await this.release([message, ...tail]);
    else
      await this.giveBack(
        [message, ...tail],
        transientBackoffSeconds(attempts),
      );
    return "stop";
  }

  // The count is written in a transaction of its own; if the database cannot even take that, the failure is not the message's and is not counted.
  private async countFailure(messageId: string): Promise<number | undefined> {
    try {
      return await this.d.failures.increment(
        this.d.db,
        CONSUMER_NAME,
        messageId,
      );
    } catch {
      return undefined;
    }
  }

  private async forgetFailures(messageId: string): Promise<void> {
    try {
      await this.d.failures.clear(this.d.db, CONSUMER_NAME, messageId);
    } catch {
      log.warn({ event: "consumer_failures_not_cleared", messageId }); // a row that stays is cleared by the next success, or ends with the message
    }
  }

  // The dead letter first, the delete of the origin after: a failure between the two leaves a message that is sent again, never one that is lost.
  private async deadLetter(
    message: Message,
    errorCode: string,
  ): Promise<boolean> {
    try {
      await this.d.deadLetter.send({
        body: message.Body ?? "",
        groupId: message.Attributes?.MessageGroupId ?? "none",
        sourceMessageId: message.MessageId!,
        errorCode,
        receiveCount: receiveCount(message),
      });
    } catch {
      log.error({
        event: "consumer_dead_letter_failed",
        messageId: message.MessageId,
        errorCode,
      });
      return false;
    }
    this.d.metrics.dlqMessages.inc({ reason: errorCode });
    this.d.metrics.consumerMessages.inc({ outcome: "dead_lettered" });
    await this.ack(message);
    return true;
  }

  // A delete that fails leaves a message that comes back and is a duplicate delivery: harmless, so it is said and left.
  private async ack(message: Message): Promise<void> {
    try {
      await this.d.sqs.send(
        new DeleteMessageCommand({
          QueueUrl: this.queueUrl,
          ReceiptHandle: message.ReceiptHandle!,
        }),
      );
    } catch {
      log.warn({ event: "consumer_ack_failed", messageId: message.MessageId });
    }
  }

  private async refresh(message: Message): Promise<void> {
    await this.changeVisibility(
      message,
      this.d.config.timings.sqsVisibilityTimeoutS,
    );
  }

  private async giveBack(messages: Message[], seconds: number): Promise<void> {
    this.d.metrics.retries.inc(messages.length);
    this.d.metrics.consumerMessages.inc(
      { outcome: "retried" },
      messages.length,
    );
    await Promise.all(messages.map((m) => this.changeVisibility(m, seconds)));
  }

  private async release(messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    this.d.metrics.retries.inc(messages.length);
    this.d.metrics.consumerMessages.inc(
      { outcome: "released" },
      messages.length,
    );
    await Promise.all(messages.map((m) => this.changeVisibility(m, 0)));
  }

  private async changeVisibility(
    message: Message,
    seconds: number,
  ): Promise<void> {
    try {
      await this.d.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.queueUrl,
          ReceiptHandle: message.ReceiptHandle!,
          VisibilityTimeout: seconds,
        }),
      );
    } catch {
      log.warn({
        event: "consumer_visibility_failed",
        messageId: message.MessageId,
      }); // the message comes back when its own timeout ends
    }
  }
}
