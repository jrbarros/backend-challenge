// Authentication is a port and a guard that lets everything through (DESIGN 6.12, ADR 0010). The challenge gives it no points and asks for no
// identity provider, so none is built; what exists is the place where a request would be authenticated: a global guard that asks a port who is
// calling. Replacing one provider is what a real one takes.
import { Controller, Get, Module, Req } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { afterAll, expect, test } from "bun:test";
import { AppModule } from "../../../src/bootstrap/app.module";
import type { Services } from "../../../src/bootstrap/services";
import { AuthModule } from "../../../src/modules/auth/auth.module";
import { NoopAuthGuard } from "../../../src/modules/auth/noop-guard";
import {
  NoopProviderIdentity,
  PROVIDER_IDENTITY,
  type ProviderIdentity,
  type ProviderIdentityPort,
} from "../../../src/modules/auth/provider-identity.port";
import { money, uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { useSuite } from "../../concurrency/_setup";

@Controller()
class WhoController {
  @Get("/who") who(@Req() request: { providerIdentity?: ProviderIdentity }) {
    return { identity: request.providerIdentity ?? null };
  }
}

const apps: { close(): Promise<void> }[] = [];
afterAll(async () => {
  for (const app of apps) await app.close();
});
async function serve(module: unknown): Promise<string> {
  const app = await NestFactory.create(module as never, { logger: false });
  apps.push(app);
  await app.listen(0, "127.0.0.1");
  return `http://127.0.0.1:${new URL(await app.getUrl()).port}`;
}
const who = async (base: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/who`, { headers });
  return {
    status: res.status,
    body: (await res.json()) as { identity: ProviderIdentity | null },
  };
};

test("the guard lets a request through with credentials and without, and the port that ships knows nobody", async () => {
  @Module({ imports: [AuthModule], controllers: [WhoController] })
  class OpenModule {}
  const base = await serve(OpenModule);
  expect(await who(base)).toEqual({ status: 200, body: { identity: null } });
  expect(await who(base, { authorization: "Bearer anything-at-all" })).toEqual({
    status: 200,
    body: { identity: null },
  });
});

test("the port is the seam: another one in its place is asked on every request, with the headers, and its answer travels with the request", async () => {
  const asked: (string | undefined)[] = [];
  const known: ProviderIdentityPort = {
    async identify(request) {
      asked.push(request.headers.authorization);
      return request.headers.authorization === "Bearer token-of-x"
        ? { providerId: "provider-x" }
        : undefined;
    },
  };
  @Module({
    controllers: [WhoController],
    providers: [
      { provide: PROVIDER_IDENTITY, useValue: known },
      { provide: APP_GUARD, useClass: NoopAuthGuard },
    ],
  })
  class ReplacedModule {}
  const base = await serve(ReplacedModule);
  expect(await who(base, { authorization: "Bearer token-of-x" })).toEqual({
    status: 200,
    body: { identity: { providerId: "provider-x" } },
  });
  expect(await who(base)).toEqual({ status: 200, body: { identity: null } }); // still let through: this guard refuses nobody
  expect(asked).toEqual(["Bearer token-of-x", undefined]);
});

test("the module of the application has the port, and it is the one that knows nobody", async () => {
  const app = await NestFactory.create(
    AppModule.forServices({
      config: { roles: new Set() },
    } as unknown as Services),
    { logger: false },
  );
  apps.push(app);
  expect(app.get(PROVIDER_IDENTITY, { strict: false })).toBeInstanceOf(
    NoopProviderIdentity,
  );
});

const suite = useSuite({ instances: 1, rolesPerInstance: [["http"]] });
needs("health", "submit")(
  "the running service asks for no credentials: health is open, and a business request is served with none or with nonsense",
  async () => {
    const { cluster } = await suite();
    const base = cluster.instances[0]!.baseUrl;
    expect((await fetch(`${base}/health/live`)).status).toBe(200);
    expect((await fetch(`${base}/health/ready`)).status).toBe(200);
    const open = (headers: Record<string, string>) =>
      fetch(`${base}/wallets`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          playerId: uuid(),
          initialBalance: money("1.00"),
        }),
      });
    expect((await open({})).status).toBe(201);
    expect((await open({ authorization: "Bearer not-a-token" })).status).toBe(
      201,
    );
  },
);
