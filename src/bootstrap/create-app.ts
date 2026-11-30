// The composition root: builds the objects of an instance from its configuration, wires the controllers and the filter, and hands back the
// application with what it takes to stop it. Nothing here connects to Postgres or to SQS: the pool connects when it is used, so an instance that
// starts while a dependency is down stays alive and says so in its readiness.
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import type { Config } from "../config/config";
import { CircuitBreaker } from "../database/circuit-breaker";
import { Database } from "../database/database";
import { HealthRegistry } from "../modules/observability/health.registry";
import { AppMetrics } from "../modules/observability/metrics";
import { CommandConsumer } from "../modules/messaging/application/command-consumer";
import { DeadLetter } from "../modules/messaging/application/dead-letter";
import { createSqsClient } from "../modules/messaging/application/sqs-client";
import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { BatchSender } from "../modules/messaging/application/batch-sender";
import {
  OutboxPublisher,
  verifyEventsQueue,
} from "../modules/messaging/application/outbox-publisher";
import { RetentionJob } from "../modules/messaging/application/retention-job";
import { RetentionRepository } from "../modules/messaging/infrastructure/retention.repository";
import { OutboxClaimRepository } from "../modules/messaging/infrastructure/outbox-claim.repository";
import { MessageFailuresRepository } from "../modules/messaging/infrastructure/message-failures.repository";
import { InboxRepository } from "../modules/messaging/infrastructure/inbox.repository";
import { OutboxRepository } from "../modules/messaging/infrastructure/outbox.repository";
import { CreateWallet } from "../modules/wallet/application/create-wallet";
import { ReconcileWallet } from "../modules/wallet/application/reconcile-wallet";
import { WalletQueries } from "../modules/wallet/application/wallet-queries";
import { TransactionQueries } from "../modules/wagering/application/transaction-queries";
import { LedgerRepository } from "../modules/wallet/infrastructure/ledger.repository";
import { WalletRepository } from "../modules/wallet/infrastructure/wallet.repository";
import { PendingWorker } from "../modules/wagering/application/pending-worker";
import { ProcessWagerTransaction } from "../modules/wagering/application/process-wager-transaction";
import { RecoveryGrace } from "../modules/wagering/application/recovery-grace";
import { WalletAdmission } from "../modules/wagering/application/wallet-admission";
import { PendingRepository } from "../modules/wagering/infrastructure/pending.repository";
import { TransactionRepository } from "../modules/wagering/infrastructure/transaction.repository";
import { ProblemFilter } from "../shared/http/problem.filter";
import { FaultInjector } from "../shared/fault-injector";
import { configureLogger, log } from "../shared/logger";
import {
  type Clock,
  type IdGenerator,
  systemClock,
  uuidV7,
} from "../shared/ports";
import { AppModule } from "./app.module";
import type { Stopper } from "./shutdown";
import type { Services } from "./services";
import { closeHttp } from "./close-http";

// What a probe may take to connect and to answer: a dedicated connection, so a frozen server is told apart from a slow one.
const PROBE_TIMEOUT_MS = 1_500;

export interface CreatedApp {
  app: INestApplication;
  services: Services;
  start(): void; // the background roles of the instance (the consumer, the publisher, the worker), after the objects exist and before traffic is expected
  stoppers: Stopper[]; // in the order they stop: the consumer, the worker, the publisher, the HTTP server, the database
  close(): Promise<void>; // all of them, in that order
}

export async function createApp(
  config: Config,
  overrides: { clock?: Clock; ids?: IdGenerator } = {},
): Promise<CreatedApp> {
  configureLogger({ level: config.logLevel, instanceId: config.instanceId });
  const t = config.timings;
  if (config.roles.has("publisher")) {
    const check = createSqsClient(config, { health: true });
    try {
      await verifyEventsQueue(config, check); // a queue that is not FIFO, or the commands queue, stops the process here, before anything is built
    } finally {
      check.destroy();
    }
  }
  const metrics = new AppMetrics();
  let breaker!: CircuitBreaker; // made right after the database, which it probes; the database does not fail before its first use
  const databaseOptions = {
    databaseUrl: config.databaseUrl,
    acquireTimeoutMs: t.dbAcquireTimeoutMs,
    lockTimeoutMs: t.lockTimeoutMs,
    statementTimeoutMs: t.statementTimeoutMs,
    idleInTransactionTimeoutMs: t.idleInTransactionTimeoutMs,
    onInfraFailure: () => breaker.reportInfraFailure(),
  };
  const db = await Database.create({
    ...databaseOptions,
    poolMax: t.dbPoolMax,
    admission: {
      maxQueue: t.dbQueueMax,
      maxWaitMs: t.dbQueueWaitMs,
      onChange: ({ active, queued }) => {
        metrics.databaseActive.set(active);
        metrics.databaseQueued.set(queued);
      },
      onReject: () => metrics.databaseRejected.inc(),
    },
  });
  breaker = new CircuitBreaker({
    minCooldownMs: t.breakerCooldownMinMs,
    maxCooldownMs: t.breakerCooldownMaxMs,
    probe: () => db.ping(PROBE_TIMEOUT_MS),
    onChange: (open) => {
      metrics.breakerOpen.set(open ? 1 : 0);
      if (open) log.warn({ event: "circuit_breaker_opened" });
      else log.info({ event: "circuit_breaker_closed" });
    },
  });
  metrics.bindDatabase(db);
  const repos = {
    wallets: new WalletRepository(),
    ledger: new LedgerRepository(),
    transactions: new TransactionRepository(),
    outbox: new OutboxRepository(),
    inbox: new InboxRepository(),
    pending: new PendingRepository(),
  };
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? uuidV7;
  const faults = new FaultInjector({
    point: config.faultInjection,
    nodeEnv: config.nodeEnv,
  });
  const health = new HealthRegistry();
  health.register("postgres", async () => {
    try {
      await db.ping(1_000);
      return "up";
    } catch {
      return "down";
    }
  });
  health.register("circuit-breaker", async () =>
    breaker.state === "closed" ? "closed" : "open",
  ); // half-open is open: nothing is trusted until a probe says so
  const services: Services = {
    config,
    db,
    breaker,
    faults,
    metrics,
    health,
    walletQueries: new WalletQueries(db),
    reconcile: new ReconcileWallet(db, metrics),
    transactionQueries: new TransactionQueries(db),
    createWallet: new CreateWallet(
      db,
      repos.wallets,
      repos.ledger,
      repos.transactions,
      repos.outbox,
      clock,
      ids,
    ),
    processWager: new ProcessWagerTransaction({
      db,
      metrics,
      ...repos,
      admission: new WalletAdmission({
        maxInFlight: t.walletMaxInFlight,
        maxQueue: t.walletMaxQueue,
        maxWaitMs: t.walletMaxWaitMs,
      }),
      clock,
      ids,
      timings: {
        ttlMs: t.pendingTtlMs,
        backoffBaseMs: t.pendingBackoffBaseMs,
        backoffCapMs: t.pendingBackoffCapMs,
      },
      faults,
    }),
  };

  const sqsClients: { destroy(): void }[] = []; // closed when the consumer stops: an idle socket of a client nobody uses any more stays open and counts
  if (config.roles.has("consumer")) {
    const sqs = createSqsClient(config);
    const probe = createSqsClient(config, { health: true });
    sqsClients.push(sqs, probe);
    const queueUrl = config.sqs.commandQueueUrl!;
    // one attempt and one second, and it only asks: a queue that is not there is `down`, never created
    health.register("sqs:transactions", async () => {
      try {
        await probe.send(
          new GetQueueAttributesCommand({
            QueueUrl: queueUrl,
            AttributeNames: ["QueueArn"],
          }),
        );
        return "up";
      } catch {
        return "down";
      }
    });
    services.consumer = new CommandConsumer({
      config,
      sqs,
      useCase: services.processWager,
      breaker,
      faults,
      metrics,
      deadLetter: new DeadLetter(sqs, config.sqs.dlqUrl!),
      db,
      failures: new MessageFailuresRepository(),
    });
  }

  // Scheduled here, with nothing to call it: every instance with the role looks at the pending transactions that are due. The grace is its own,
  // and it is applied by the worker before its first claim and after every recovery of the database.
  if (config.roles.has("worker")) {
    const grace = new RecoveryGrace({
      pending: repos.pending,
      db,
      breaker,
      graceMs: t.recoveryGraceMs,
    });
    services.worker = new PendingWorker({
      config,
      db,
      pending: repos.pending,
      useCase: services.processWager,
      breaker,
      grace,
    });
  }

  const publisherClients: { destroy(): void }[] = [];
  let retention: RetentionJob | undefined;
  let outboxDb: Database | undefined;
  if (config.roles.has("publisher")) {
    const events = createSqsClient(config, {
      requestTimeoutMs: t.outboxRequestTimeoutMs,
      maxAttempts: 1,
    }); // one attempt: the outbox is the retry
    const probe = createSqsClient(config, { health: true });
    publisherClients.push(events, probe);
    const eventsUrl = config.sqs.eventsQueueUrl!;
    health.register("sqs:events", async () => {
      try {
        await probe.send(
          new GetQueueAttributesCommand({
            QueueUrl: eventsUrl,
            AttributeNames: ["QueueArn"],
          }),
        );
        return "up";
      } catch {
        return "down";
      }
    });
    // The publisher has connections of its own. It takes one for every statement (a claim, then a mark for each call to the queue), and through
    // the pool of the instance each of them waited behind the requests: half of its cycle while the instance was busy, and an outbox that fell
    // behind for as long as that lasted (record 0011).
    outboxDb = await Database.create({
      ...databaseOptions,
      poolMax: t.outboxDbPoolMax,
    });
    services.publisher = new OutboxPublisher({
      config,
      claims: new OutboxClaimRepository(outboxDb),
      sender: new BatchSender(events, eventsUrl),
      faults,
      metrics,
    });
    retention = new RetentionJob(config, new RetentionRepository(db)); // ages out what the publisher and the consumer left behind
  }

  const app = await NestFactory.create(AppModule.forServices(services), {
    logger: false,
  });
  // An idle connection is kept longer than whoever is in front keeps its own (a load balancer: sixty seconds is the usual). A server that
  // closes first resets the request that was just being sent on that connection, and the runtime closes after five seconds unless told.
  const httpServer = app.getHttpServer() as {
    keepAliveTimeout: number;
    headersTimeout: number;
  };
  httpServer.keepAliveTimeout = t.httpKeepAliveMs;
  httpServer.headersTimeout = t.httpKeepAliveMs + 1_000; // the time to send the headers of a request must not be the shorter of the two
  app.useGlobalFilters(new ProblemFilter());
  // latency by the pattern of the route that answered (`/wallets/:id`), never by the path that was asked: the paths are unbounded, a label is not
  app.use((req: Request, res: Response, next: NextFunction) => {
    const stop = services.metrics.httpDuration.startTimer();
    res.on("finish", () =>
      stop({
        route: (req.route?.path as string | undefined) ?? "unmatched",
        method: req.method,
        status: String(res.statusCode),
      }),
    );
    next();
  });
  // the correlation id: the one the caller sent, or one made here, and echoed so that both sides can find the request in their logs
  app.use((req: Request, res: Response, next: NextFunction) => {
    const sent = req.headers["x-correlation-id"];
    const correlationId =
      typeof sent === "string" && sent !== "" && sent.length <= 128
        ? sent
        : crypto.randomUUID();
    res.locals.correlationId = correlationId;
    res.setHeader("x-correlation-id", correlationId);
    next();
  });
  const stoppers: Stopper[] = [
    ...(services.consumer
      ? [
          {
            name: "consumer",
            async stop() {
              await services.consumer!.stop();
              for (const client of sqsClients) client.destroy();
            },
          },
        ]
      : []),
    // after the consumer, which feeds it, and before the publisher, which sends what its last pass committed
    ...(services.worker
      ? [{ name: "worker", stop: () => services.worker!.stop() }]
      : []),
    ...(services.publisher
      ? [
          {
            name: "publisher",
            async stop() {
              await retention?.stop();
              await services.publisher!.stop();
              for (const client of publisherClients) client.destroy();
              await outboxDb?.close();
            },
          },
        ]
      : []),
    {
      name: "http",
      async stop() {
        await closeHttp(app, app.getHttpServer());
      },
    },
    {
      name: "database",
      async stop() {
        breaker.dispose();
        await db.close();
      },
    },
  ];
  return {
    app,
    services,
    start() {
      services.consumer?.start();
      services.worker?.start();
      services.publisher?.start();
      retention?.start();
    },
    stoppers,
    async close() {
      for (const stopper of stoppers) await stopper.stop();
    },
  };
}
