import { afterAll, beforeEach, expect, test } from "bun:test";
import { ApiClient, ApiError } from "./api-client";
import { wagerBody } from "./builders";

// An echo-style stand-in for the app: it records every request and answers what the test set.
const seen: { method: string; path: string; headers: Headers; body: string }[] =
  [];
let respond: (req: Request) => Response | Promise<Response> = () =>
  Response.json({});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    seen.push({
      method: req.method,
      path: req.url.slice(url.origin.length),
      headers: req.headers,
      body: await req.text(),
    }); // raw: URL.search would hide a lone ?
    return respond(req);
  },
});
afterAll(() => {
  void server.stop(true);
});
beforeEach(() => {
  seen.length = 0;
  respond = () => Response.json({});
});

const api = new ApiClient(`http://127.0.0.1:${server.port}`);
const wallet = { id: "wallet-1", playerId: "player-1" };
const bet = wagerBody({
  wallet,
  kind: "BET",
  amount: "25.00",
  externalId: "transaction-123",
});

test("submit posts the body and defaults the Idempotency-Key to providerId:externalTransactionId", async () => {
  respond = () =>
    Response.json(
      { transactionId: "t-1", status: "PROCESSED", idempotentReplay: false },
      { status: 201 },
    );
  const res = await api.submit(bet);
  expect(res.status).toBe(201);
  expect(res.body).toEqual({
    transactionId: "t-1",
    status: "PROCESSED",
    idempotentReplay: false,
  });
  expect(seen).toHaveLength(1);
  expect([seen[0]!.method, seen[0]!.path]).toEqual([
    "POST",
    "/wagering/transactions",
  ]);
  expect(seen[0]!.headers.get("idempotency-key")).toBe(
    "provider-a:transaction-123",
  );
  expect(seen[0]!.headers.get("content-type")).toContain("application/json");
  expect(JSON.parse(seen[0]!.body)).toEqual(bet);
});

test("an explicit key overrides the default, and key null sends no header at all", async () => {
  await api.submit(bet, { key: "my-own-key" });
  expect(seen[0]!.headers.get("idempotency-key")).toBe("my-own-key");
  await api.submit(bet, { key: null });
  expect(seen[1]!.headers.has("idempotency-key")).toBe(false);
});

test("a 503 is returned as data, not thrown", async () => {
  respond = () =>
    Response.json(
      { error: "unavailable" },
      { status: 503, headers: { "retry-after": "1" } },
    );
  const res = await api.submit(bet);
  expect(res.status).toBe(503);
  expect(res.body).toEqual({ error: "unavailable" });
  expect(res.headers.get("retry-after")).toBe("1");
});

test("a body that is not JSON comes back as text, an empty body as undefined", async () => {
  respond = () =>
    new Response("bad gateway", {
      status: 502,
      headers: { "content-type": "text/plain" },
    });
  expect((await api.submit(bet)).body).toBe("bad gateway");
  respond = () => new Response(null, { status: 204 });
  expect((await api.submit(bet)).body).toBeUndefined();
});

test("a text body that looks like JSON stays text, and a JSON body that does not parse comes back as text", async () => {
  respond = () =>
    new Response("123", { headers: { "content-type": "text/plain" } });
  expect((await api.submit(bet)).body).toBe("123");
  respond = () =>
    new Response('{"broken":', {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  expect((await api.submit(bet)).body).toBe('{"broken":');
});

test("createWallet posts the wallet and returns it; a refusal throws an ApiError with status and body", async () => {
  const view = {
    id: "w-1",
    playerId: "p-1",
    balance: { amount: "1000.00", currency: "BRL" },
    version: 1,
  };
  respond = () => Response.json(view, { status: 201 });
  expect(
    await api.createWallet({
      playerId: "p-1",
      initialBalance: { amount: "1000.00", currency: "BRL" },
    }),
  ).toEqual(view);
  expect([seen[0]!.method, seen[0]!.path]).toEqual(["POST", "/wallets"]);
  expect(JSON.parse(seen[0]!.body)).toEqual({
    playerId: "p-1",
    initialBalance: { amount: "1000.00", currency: "BRL" },
  });

  respond = () => Response.json({ error: "duplicate" }, { status: 409 });
  const failure = await api
    .createWallet({
      playerId: "p-1",
      initialBalance: { amount: "1.00", currency: "BRL" },
    })
    .catch((e) => e);
  expect(failure).toBeInstanceOf(ApiError);
  expect(failure).toMatchObject({ status: 409, body: { error: "duplicate" } });
  expect(failure.message).toContain("POST /wallets answered 409");
});

test("the query calls use the endpoints of the spec", async () => {
  respond = () => Response.json({ ok: true });
  await api.getWallet("w-1");
  await api.getTransaction("t-1");
  await api.reconcile("w-1");
  await api.ledger("w-1");
  await api.ledger("w-1", { cursor: "abc", limit: 50 });
  await api.ledger("w-1", { limit: 0 });
  expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
    "GET /wallets/w-1",
    "GET /wagering/transactions/t-1",
    "POST /wallets/w-1/reconciliation",
    "GET /wallets/w-1/ledger",
    "GET /wallets/w-1/ledger?cursor=abc&limit=50",
    "GET /wallets/w-1/ledger?limit=0",
  ]);
});

test("ids are path segments: slashes and spaces are encoded", async () => {
  await api.getWallet("a/b c");
  await api.getTransaction("a/b c");
  await api.reconcile("a/b c");
  await api.ledger("a/b c");
  expect(seen.map((r) => r.path)).toEqual([
    "/wallets/a%2Fb%20c",
    "/wagering/transactions/a%2Fb%20c",
    "/wallets/a%2Fb%20c/reconciliation",
    "/wallets/a%2Fb%20c/ledger",
  ]);
});

test("the query calls throw an ApiError on a refusal", async () => {
  respond = () => Response.json({ error: "not found" }, { status: 404 });
  for (const call of [
    () => api.getWallet("x"),
    () => api.getTransaction("x"),
    () => api.reconcile("x"),
    () => api.ledger("x"),
  ]) {
    await expect(call()).rejects.toMatchObject({ status: 404 });
  }
});

test("health returns the status and body of live and ready, a 503 included", async () => {
  respond = (req) =>
    new URL(req.url).pathname === "/health/ready"
      ? Response.json({ status: "degraded" }, { status: 503 })
      : Response.json({ status: "ok" });
  expect(await api.health("live")).toEqual({
    status: 200,
    body: { status: "ok" },
  });
  expect(await api.health("ready")).toEqual({
    status: 503,
    body: { status: "degraded" },
  });
  expect(seen.map((r) => r.path)).toEqual(["/health/live", "/health/ready"]);
});

const exposition = `# HELP wager_transactions_total Transactions by outcome.
# TYPE wager_transactions_total counter
wager_transactions_total{status="PROCESSED",kind="BET"} 7
wager_transactions_total{status="PROCESSED",kind="WIN"} 3
wager_transactions_total{status="REJECTED",kind="BET"} 1.5e0
wager_transactions_total_created{status="PROCESSED"} 99
# TYPE dlq_messages_total counter
# TYPE circuit_breaker_open gauge
circuit_breaker_open 1
# TYPE outbox_lag_seconds gauge
outbox_lag_seconds 0.25
`;
const withMetrics = () => {
  respond = () =>
    new Response(exposition, {
      headers: { "content-type": "text/plain; version=0.0.4" },
    });
};

test("metric sums every series of that name, and only that name", async () => {
  withMetrics();
  expect(await api.metric("wager_transactions_total")).toBe(11.5);
  expect(await api.metric("circuit_breaker_open")).toBe(1);
  expect(await api.metric("outbox_lag_seconds")).toBe(0.25);
  expect(seen[0]).toMatchObject({ method: "GET", path: "/metrics" });
});

test("metric can keep only the series that carry the given labels", async () => {
  withMetrics();
  expect(
    await api.metric("wager_transactions_total", { status: "PROCESSED" }),
  ).toBe(10);
  expect(
    await api.metric("wager_transactions_total", {
      status: "PROCESSED",
      kind: "WIN",
    }),
  ).toBe(3);
  expect(
    await api.metric("wager_transactions_total", { status: "FAILED" }),
  ).toBe(0);
});

test("metric counts a declared metric without series as 0 and refuses a name that is not exposed", async () => {
  withMetrics();
  expect(await api.metric("dlq_messages_total")).toBe(0);
  await expect(api.metric("dlq_messages_totl")).rejects.toThrow(
    /metric "dlq_messages_totl" is not exposed/,
  );
});

test("metric throws when /metrics itself fails", async () => {
  respond = () => new Response("boom", { status: 500 });
  await expect(api.metric("anything")).rejects.toMatchObject({ status: 500 });
});

test("a request that never answers fails after the timeout instead of hanging", async () => {
  let release = () => {};
  respond = () =>
    new Promise<Response>((resolve) => {
      release = () => resolve(new Response("late"));
    });
  const impatient = new ApiClient(`http://127.0.0.1:${server.port}`, {
    timeoutMs: 150,
  });
  const started = performance.now();
  await expect(impatient.submit(bet)).rejects.toThrow();
  expect(performance.now() - started).toBeLessThan(2_000);
  release(); // let the stub's handler finish, or stopping the server would wait for it
});
