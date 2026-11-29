# 0010. Authentication is a port and a guard that refuses nobody; no identity provider is built

**Status:** accepted

## Context

The statement of the challenge puts authentication before everything else to say what it is worth: no points. It prescribes no mechanism, expects an external identity provider if one is integrated, forbids a handmade scheme (no table of users, no password hashes), and accepts a solution without authentication on three conditions: the decision is written down, the design that would be adopted is described, and the extension point is explicit in the code. The health endpoints stay open in any case, and a message from the queue is a trusted internal channel whose provider identity is still checked by the rules of the domain.

Every hour spent on a provider, its realm, its clients and its tokens is an hour not spent on what is graded: money that is right under concurrency, with two doors and three instances.

## Decision

- **No identity provider is integrated and nothing is handmade.** The service authenticates nobody.
- **The extension point is in the request path, not beside it.** `ProviderIdentityPort` answers one question, given the headers of a request: which provider is calling, or nobody. The implementation that ships knows nobody. A guard on every route asks the port and leaves the answer on the request (`providerIdentity`); then it lets the request through, whatever the answer. Replacing the port is one provider in the composition of the application, and the test of the guard does exactly that.
- **The design that the port is cut for** is an external provider speaking OpenID Connect (Keycloak or Zitadel in a compose file):
  - one client per game provider, with the `client_credentials` grant: the callers are servers, not people;
  - the access token carries a `provider_id` claim, and the implementation of the port verifies the token (signature by the published keys, issuer, audience, expiry) behind a verifier of its own, so that the keys can be cached and the tests can sign their own tokens;
  - the guard then refuses a request with no identity (401), refuses a body whose `providerId` is not the caller's (403), and a provider that asks for a transaction of another one is told it does not exist (404, never 403: the answer must not say what exists);
  - it fails closed: when the keys cannot be fetched and none is cached, the port throws and the request is answered 503 with `Retry-After`, never 401 (a valid client must not be told its credentials are wrong because the identity provider is out) and never let through;
  - the health endpoints stay open, and the queue stays a trusted channel: its messages are authenticated by who may write to the queue, and the provider they name goes through the same rules as an HTTP body.
- The use cases do not change when this is built: the provider is already part of every key (idempotency is per provider) and of every rule that compares a transaction with its reference.

## Consequences

As it stands, anyone who can reach the port can submit a transaction in the name of any provider: the service is to be run inside a trusted network, behind something that authenticates, until the port has a real implementation. That is said in the limitations of `ARCHITECTURE.md`.

What the design leaves open, because nothing here needs it yet: rate limits per provider, the rotation of client secrets, and transport security between the service and the queue.

Rejected: a shared secret in a header compared by the service (handmade, and exactly what the statement asks not to do); an identity provider in the compose file with no enforcement behind it (a container that decorates); and a guard with an empty body next to an interface nothing calls (an extension point that is never exercised is not known to work).
