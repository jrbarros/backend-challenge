// Authentication as the application has it: the port with the implementation that knows nobody, and the guard on every route.
import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { NoopAuthGuard } from "./noop-guard";
import {
  NoopProviderIdentity,
  PROVIDER_IDENTITY,
} from "./provider-identity.port";

@Module({
  providers: [
    { provide: PROVIDER_IDENTITY, useClass: NoopProviderIdentity },
    { provide: APP_GUARD, useClass: NoopAuthGuard },
  ],
  exports: [PROVIDER_IDENTITY],
})
export class AuthModule {}
