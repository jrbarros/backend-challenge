// The Nest module of one instance, by roles. The health endpoints are always there (a publisher-only instance is still found by them); the
// business endpoints belong to the `http` role. The roles that have no endpoint (consumer, publisher, worker) are loops, built and started by the
// composition root.
import { type DynamicModule, Module } from "@nestjs/common";
import { AuthModule } from "../modules/auth/auth.module";
import { HealthController } from "../modules/observability/health.controller";
import { MetricsController } from "../modules/observability/metrics.controller";
import {
  ProviderTransactionsController,
  WageringController,
} from "../modules/wagering/http/wagering.controller";
import { WalletController } from "../modules/wallet/http/wallet.controller";
import { SERVICES, type Services } from "./services";

@Module({})
export class AppModule {
  static forServices(services: Services): DynamicModule {
    const controllers: DynamicModule["controllers"] = [
      HealthController,
      MetricsController,
      ...(services.config.roles.has("http")
        ? [WalletController, WageringController, ProviderTransactionsController]
        : []),
    ];
    return {
      module: AppModule,
      imports: [AuthModule],
      controllers,
      providers: [{ provide: SERVICES, useValue: services }],
    }; // the guard of AuthModule is on every route
  }
}
