// The filter through a real Nest application: whatever a request throws comes out as application/problem+json of the catalog.
import { Controller, Get, Module, Post } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { DbError } from "../../database/db-error";
import { AppError } from "../errors";
import { configureLogger } from "../logger";
import { ProblemFilter } from "./problem.filter";

@Controller()
class ThrowingController {
  @Get("/business") business() {
    throw new AppError("IDEMPOTENCY_CONFLICT", {
      detail: "the key was used for another request",
    });
  }
  @Get("/busy") busy() {
    throw new AppError("WALLET_BUSY");
  }
  @Get("/gone") gone() {
    throw new AppError("WALLET_NOT_FOUND", { status: 404 });
  }
  @Get("/database") database() {
    throw new DbError(
      "LOCK_TIMEOUT",
      "select secret from wallets",
      "55P03",
      undefined,
      undefined,
    );
  }
  @Get("/bug") bug() {
    throw new Error('relation "wallets" does not exist');
  }
  @Post("/echo") echo() {
    return { ok: true };
  }
}
@Module({ controllers: [ThrowingController] })
class TestModule {}

let app: Awaited<ReturnType<typeof NestFactory.create>>;
let base = "";
const logged: string[] = [];
beforeAll(async () => {
  configureLogger({
    level: "info",
    instanceId: "test",
    destination: { write: (line: string) => void logged.push(line) },
  });
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ProblemFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${new URL(await app.getUrl()).port}`;
});
afterAll(() => app.close());

const get = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(`${base}${path}`, init);
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
};

test("a business error answers its status in problem+json with the code, the correlation id and whether it is worth sending again", async () => {
  const r = await get("/business", {
    headers: { "x-correlation-id": "corr-from-the-caller" },
  });
  expect(r.status).toBe(409);
  expect(r.headers.get("content-type")).toContain("application/problem+json");
  expect(r.headers.get("retry-after")).toBeNull();
  expect(r.body).toEqual({
    type: "about:blank",
    title: "IDEMPOTENCY_CONFLICT",
    status: 409,
    errorCode: "IDEMPOTENCY_CONFLICT",
    detail: "the key was used for another request",
    correlationId: "corr-from-the-caller",
    retryable: false,
  });
});

test("a transient error is a 503 with Retry-After and retryable true, and a correlation id is made when the caller sent none", async () => {
  const r = await get("/busy");
  expect([
    r.status,
    r.headers.get("retry-after"),
    r.body.retryable,
    r.body.errorCode,
  ]).toEqual([503, "1", true, "WALLET_BUSY"]);
  expect(r.body.correlationId).toMatch(/^[0-9a-f-]{36}$/);
});

test("a database error is mapped by what it means and shows nothing of its text", async () => {
  const r = await get("/database");
  expect([r.status, r.body.errorCode, r.headers.get("retry-after")]).toEqual([
    503,
    "LOCK_TIMEOUT",
    "1",
  ]);
  expect(JSON.stringify(r.body)).not.toContain("secret");
});

test("an unknown error is a 500, not retryable, with no message of its own, and is logged without it", async () => {
  const r = await get("/bug");
  expect([r.status, r.body.errorCode, r.body.retryable, r.body.detail]).toEqual(
    [500, "INTERNAL_ERROR", false, undefined],
  );
  expect(JSON.stringify(r.body)).not.toContain("wallets");
  expect(logged.some((l) => l.includes('"errorCode":"INTERNAL_ERROR"'))).toBe(
    true,
  );
  expect(logged.join("\n")).not.toContain("does not exist"); // the text of the error stays out of the log
});

test("WALLET_NOT_FOUND may be a 404 where the route says so, with the same code", async () => {
  const r = await get("/gone");
  expect([r.status, r.body.errorCode]).toEqual([404, "WALLET_NOT_FOUND"]);
});

test("an unknown route and an unsupported method answer in the same shape", async () => {
  for (const [path, init] of [
    ["/nowhere", {}],
    ["/business", { method: "DELETE" }],
  ] as const) {
    const r = await get(path, init);
    expect([
      r.status,
      r.body.errorCode,
      r.body.title,
      r.headers.get("content-type")?.includes("problem+json"),
    ]).toEqual([404, "ROUTE_NOT_FOUND", "ROUTE_NOT_FOUND", true]);
  }
});

test("a body that is not JSON is INVALID_PAYLOAD and a 400, not a 500", async () => {
  const r = await get("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"broken": ',
  });
  expect([r.status, r.body.errorCode]).toEqual([400, "INVALID_PAYLOAD"]);
});
