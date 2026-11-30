// The objects of one instance, built once by createApp and handed to the controllers through one token. The wiring is written out by hand in
// the composition root instead of being resolved by the container: every dependency is visible in one place, and a test can build a part of it.
import type { Config } from "../config/config";
import type { CircuitBreaker } from "../database/circuit-breaker";
import type { FaultInjector } from "../shared/fault-injector";
import type { Database } from "../database/database";
import type { CreateWallet } from "../modules/wallet/application/create-wallet";
import type { ReconcileWallet } from "../modules/wallet/application/reconcile-wallet";
import type { WalletQueries } from "../modules/wallet/application/wallet-queries";
import type { TransactionQueries } from "../modules/wagering/application/transaction-queries";
import type { ProcessWagerTransaction } from "../modules/wagering/application/process-wager-transaction";
import type { PendingWorker } from "../modules/wagering/application/pending-worker";
import type { OutboxPublisher } from "../modules/messaging/application/outbox-publisher";
import type { CommandConsumer } from "../modules/messaging/application/command-consumer";
import type { HealthRegistry } from "../modules/observability/health.registry";
import type { AppMetrics } from "../modules/observability/metrics";

export const SERVICES = Symbol("SERVICES");

export interface Services {
  config: Config;
  db: Database;
  breaker: CircuitBreaker;
  faults: FaultInjector;
  metrics: AppMetrics;
  health: HealthRegistry;
  processWager: ProcessWagerTransaction;
  createWallet: CreateWallet;
  walletQueries: WalletQueries;
  reconcile: ReconcileWallet;
  consumer?: CommandConsumer; // only with the consumer role
  publisher?: OutboxPublisher; // only with the publisher role
  worker?: PendingWorker; // only with the worker role
  transactionQueries: TransactionQueries;
}
