// Who is calling (DESIGN 6.12, ADR 0010). The service authenticates nobody: the challenge leaves authentication out, and a handmade scheme would
// be worse than none. What exists is the port a real one plugs into: given the headers of a request, say which provider it is, or that it is
// nobody. An implementation over OIDC verifies a token (client_credentials, one client per provider), reads the `provider_id` claim and answers
// with it; when it cannot reach the keys it must throw, so the request is answered 503 and never let through or called unauthorised.
export interface ProviderIdentity {
  providerId: string;
}

export interface ProviderIdentityPort {
  identify(request: {
    headers: Record<string, string | undefined>;
  }): Promise<ProviderIdentity | undefined>;
}

export const PROVIDER_IDENTITY = Symbol("PROVIDER_IDENTITY");

// The one that ships: it knows nobody.
export class NoopProviderIdentity implements ProviderIdentityPort {
  async identify(): Promise<undefined> {
    return undefined;
  }
}
