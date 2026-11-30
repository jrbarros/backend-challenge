// The publisher of the outbox (README section 11, DESIGN 6.8, ADR 0008 and 0011). It sends what the financial transactions committed, never from
// inside one: a cycle claims events in a statement of its own (a lease on the contiguous pending prefix of each aggregate), sends them outside any
// transaction with SendMessageBatch, and then marks what SQS accepted, reschedules what it did not and fails what can never be sent. A publisher that dies leaves a
// lease that expires and the next one sends the same events again: a duplicate, which the consumer of the events removes by eventId.
import { GetQueueAttributesCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { ConfigError, type Config } from "../../../config/config";
import type { FaultInjector } from "../../../shared/fault-injector";
import { log } from "../../../shared/logger";
import type { AppMetrics } from "../../observability/metrics";
import type {
  ClaimedEvent,
  OutboxClaimRepository,
} from "../infrastructure/outbox-claim.repository";
import type { BatchSender, SendOutcome } from "./batch-sender";

export interface PublisherDeps {
  config: Config;
  claims: OutboxClaimRepository;
  sender: BatchSender;
  faults: FaultInjector;
  metrics: AppMetrics;
  onClaim?: (events: ClaimedEvent[], token: string) => void; // the tests watch who owns what
}
export interface CycleResult {
  claimed: number;
  published: number;
  retried: number;
  failed: number;
}

const SQS_BATCH_ENTRIES = 10; // what one SendMessageBatch takes
const ERROR_BACKOFF_MIN_MS = 200;
const ERROR_BACKOFF_MAX_MS = 5_000;
const NOTHING_PUBLISHED = "nothing published"; // what the loop remembers of a cycle that sent nothing, so it is said once
const ACK_WAIT_MS = 5;

// Coalesce promptly completed sends, but let a fast wallet go on while another SQS call is slow.
// Workers await their acknowledgement: no more than `parallelism` calls can be sent and unmarked at once.
class Acknowledgements {
  private readonly pending: {
    outcome: SendOutcome;
    resolve(): void;
    reject(error: unknown): void;
  }[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private marking = false;

  constructor(
    private readonly parallelism: number,
    private readonly record: (outcome: SendOutcome) => Promise<void>,
  ) {}

  add(outcome: SendOutcome): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ outcome, resolve, reject });
      if (this.pending.length >= this.parallelism) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), ACK_WAIT_MS);
    });
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private flush(): void {
    if (this.marking) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const entries = this.pending.splice(0, this.parallelism);
    if (entries.length === 0) return;
    this.marking = true;
    const combined: SendOutcome = { successful: [], retry: [], permanent: [] };
    for (const { outcome } of entries) {
      combined.successful.push(...outcome.successful);
      combined.retry.push(...outcome.retry);
      combined.permanent.push(...outcome.permanent);
    }
    void this.record(combined)
      .then(
        () => {
          for (const entry of entries) entry.resolve();
        },
        (error) => {
          for (const entry of entries) entry.reject(error);
        },
      )
      .finally(() => {
        this.marking = false;
        if (this.pending.length) this.flush();
      });
  }
}

export class OutboxPublisher {
  private stopping = false;
  private loop?: Promise<void>;
  private wake?: () => void;

  constructor(private readonly d: PublisherDeps) {}

  start(): void {
    this.loop ??= this.run();
  }

  // Finishes the cycle in hand: a batch that was claimed is sent and marked, or left to expire; it is never dropped half way.
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  // One cycle. An error of the database (the claim, or a mark after the send) is thrown: the lease will end and the events go again.
  async runOnce(): Promise<CycleResult> {
    const t = this.d.config.timings;
    const token = crypto.randomUUID();
    const events = await this.d.claims.claim({
      token,
      leaseMs: t.outboxLeaseMs,
      maxTotal: t.outboxClaimBatch,
      maxPerAggregate: t.outboxBatchPerAggregate,
    });
    this.d.onClaim?.(events, token);
    const result: CycleResult = {
      claimed: events.length,
      published: 0,
      retried: 0,
      failed: 0,
    };
    if (events.length === 0) return result;

    const groups = new Map<string, ClaimedEvent[]>();
    for (const event of events) {
      const group = groups.get(event.aggregateId);
      if (group) group.push(event);
      else groups.set(event.aggregateId, [event]);
    } // already in (aggregate, seq) order
    // Whole aggregates are packed into calls of up to ten entries, which is what SendMessageBatch takes. The events of an aggregate are never
    // split across two calls, so their order is the order inside one call; and with many wallets a call is not spent on one or two events.
    const calls: ClaimedEvent[][] = [];
    for (const group of groups.values()) {
      const last = calls.at(-1);
      if (last && last.length + group.length <= SQS_BATCH_ENTRIES)
        last.push(...group);
      else calls.push([...group]);
    }
    const acknowledgements = new Acknowledgements(
      t.outboxParallelism,
      (outcome) => this.mark(outcome, token, result),
    );
    let next = 0;
    let failed = false;
    const worker = async () => {
      try {
        for (let i = next++; i < calls.length && !failed; i = next++) {
          await acknowledgements.add(await this.send(calls[i]!));
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    try {
      // Wait for all in-flight sends and known acknowledgements even if another worker failed. Remaining leased events recover on expiry.
      const sent = await Promise.allSettled(
        Array.from(
          { length: Math.min(t.outboxParallelism, calls.length) },
          worker,
        ),
      );
      const failure = sent.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    } finally {
      acknowledgements.dispose();
    }
    return result;
  }

  private async send(call: ClaimedEvent[]): Promise<SendOutcome> {
    const started = performance.now();
    try {
      return await this.d.sender.send(call);
    } finally {
      this.d.metrics.outboxBatchSend.observe(
        (performance.now() - started) / 1000,
      );
    }
  }

  private async mark(
    outcome: SendOutcome,
    token: string,
    result: CycleResult,
  ): Promise<void> {
    // sent and not yet marked: the window in which a crash leaves a duplicate for the next owner of the lease
    if (outcome.successful.length > 0)
      this.d.faults.hit("crash_after_send_before_mark");

    const published = await this.d.claims.markPublished(outcome.successful);
    result.published += published;
    this.d.metrics.outboxPublished.inc(published);
    result.retried += await this.d.claims.scheduleRetry({
      ids: outcome.retry,
      token,
    });
    const byCode = new Map<string, string[]>();
    for (const { id, code } of outcome.permanent)
      byCode.set(code, [...(byCode.get(code) ?? []), id]);
    for (const [code, ids] of byCode) {
      const failed = await this.d.claims.markFailed({ ids, token, code });
      result.failed += failed;
      this.d.metrics.outboxFailed.inc(failed);
      for (const id of ids)
        log.error({
          event: "outbox_event_failed",
          errorCode: code,
          messageId: id,
        }); // the id of the event, nothing of what it says
    }
  }

  private async run(): Promise<void> {
    const { outboxPollMs } = this.d.config.timings;
    let backoffMs = 0;
    let lastError = "";
    while (!this.stopping) {
      try {
        const cycle = await this.runOnce();
        if (cycle.claimed > 0 && cycle.published === 0 && cycle.failed === 0) {
          // Nothing of what it claimed was taken: the queue is not there. Each event has its own backoff, but with a backlog there are always
          // others that are due, and going through all of them, claiming and rescheduling, is a load on the database that sends nothing.
          if (lastError !== NOTHING_PUBLISHED)
            log.warn({ event: "outbox_nothing_published" });
          lastError = NOTHING_PUBLISHED;
          backoffMs =
            backoffMs === 0
              ? ERROR_BACKOFF_MIN_MS
              : Math.min(backoffMs * 2, ERROR_BACKOFF_MAX_MS);
          await this.sleep(backoffMs);
          continue;
        }
        backoffMs = 0;
        lastError = "";
        if (cycle.claimed > 0) continue; // there may be more: no wait
      } catch (error) {
        // a database that is out is waited out with a growing pause, and said once per kind of error, never in a tight loop
        const kind = error instanceof Error ? error.name : "UnknownError";
        if (kind !== lastError)
          log.warn({ event: "outbox_cycle_failed", errorCode: kind });
        lastError = kind;
        backoffMs =
          backoffMs === 0
            ? ERROR_BACKOFF_MIN_MS
            : Math.min(backoffMs * 2, ERROR_BACKOFF_MAX_MS);
        await this.sleep(backoffMs);
        continue;
      }
      await this.sleep(outboxPollMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      this.wake = done;
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

// At the start: the events queue must be a FIFO queue and not the commands queue (the events would be consumed as commands). A queue that cannot
// be reached is not an error of the configuration: the publisher starts anyway and readiness says `down` until it answers.
export async function verifyEventsQueue(
  config: Config,
  client: Pick<SQSClient, "send">,
): Promise<void> {
  const attributes = async (url: string) => {
    let last: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return (
          (
            await client.send(
              new GetQueueAttributesCommand({
                QueueUrl: url,
                AttributeNames: ["QueueArn", "FifoQueue"],
              }),
            )
          ).Attributes ?? {}
        );
      } catch (error) {
        last = error;
        await Bun.sleep(300);
      }
    }
    log.warn({
      event: "events_queue_unreachable_at_start",
      errorCode: last instanceof Error ? last.name : "UnknownError",
    });
    return undefined;
  };
  const events = await attributes(config.sqs.eventsQueueUrl!);
  if (!events) return;
  if (events.FifoQueue !== "true")
    throw new ConfigError(
      "SQS_EVENTS_QUEUE_URL is not a FIFO queue: the events of a wallet must keep their order",
    );
  if (config.sqs.commandQueueUrl) {
    const commands = await attributes(config.sqs.commandQueueUrl);
    if (commands && commands.QueueArn === events.QueueArn)
      throw new ConfigError(
        "SQS_EVENTS_QUEUE_URL and SQS_COMMAND_QUEUE_URL are the same queue: the events would be consumed as commands",
      );
  }
}
