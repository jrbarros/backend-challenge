// The place where a request would be authenticated: a guard on every route, which asks the port who is calling and leaves the answer on the
// request. This one refuses nobody, whatever the answer. The guard that replaces it has three things to add: refuse a request with no identity
// (fail closed), refuse a body whose `providerId` is not the caller's, and leave the health endpoints open.
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from "@nestjs/common";
import {
  PROVIDER_IDENTITY,
  type ProviderIdentity,
  type ProviderIdentityPort,
} from "./provider-identity.port";

interface IncomingRequest {
  headers: Record<string, string | string[] | undefined>;
  providerIdentity?: ProviderIdentity;
}

@Injectable()
export class NoopAuthGuard implements CanActivate {
  constructor(
    @Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<IncomingRequest>();
    const headers = Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [
        name,
        Array.isArray(value) ? value.join(", ") : value,
      ]),
    );
    request.providerIdentity = await this.identity.identify({ headers });
    return true;
  }
}
