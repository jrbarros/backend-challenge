import { expect, test } from "bun:test";
import { ZodError } from "zod";
import { DbError } from "../database/db-error";
import { AppError, ERROR_CATALOG, type ErrorCode, toAppError } from "./errors";

// The catalog is the contract with the providers (DESIGN 7): which status, and whether sending the same thing again can help.
const EXPECTED: Record<ErrorCode, [number, boolean, number | undefined]> = {
  INVALID_PAYLOAD: [400, false, undefined],
  INVALID_MONEY: [400, false, undefined],
  MISSING_IDEMPOTENCY_KEY: [400, false, undefined],
  INVALID_KIND: [400, false, undefined],
  INVALID_CURSOR: [400, false, undefined],
  IDEMPOTENCY_CONFLICT: [409, false, undefined],
  EXTERNAL_TRANSACTION_CONFLICT: [409, false, undefined],
  MESSAGE_ID_CONFLICT: [409, false, undefined],
  WALLET_ALREADY_EXISTS: [409, false, undefined],
  WALLET_NOT_FOUND: [422, false, undefined],
  TRANSACTION_NOT_FOUND: [404, false, undefined],
  ROUTE_NOT_FOUND: [404, false, undefined],
  LOCK_TIMEOUT: [503, true, 1],
  DEPENDENCY_UNAVAILABLE: [503, true, 1],
  TRANSIENT_DB_ERROR: [503, true, 1],
  WALLET_BUSY: [503, true, 1],
  SERVICE_BUSY: [503, true, 1],
  INTERNAL_INVARIANT_VIOLATION: [500, false, undefined],
  INTERNAL_ERROR: [500, false, undefined],
};

test.each(Object.entries(EXPECTED))(
  "the catalog says %s is status %p",
  (code, [status, retryable, retryAfterS]) => {
    expect(ERROR_CATALOG[code as ErrorCode]).toEqual({
      status,
      retryable,
      ...(retryAfterS === undefined ? {} : { retryAfterS }),
    });
  },
);

test("the catalog has no entry that the table above does not know, and every 503 says when to come back", () => {
  expect(Object.keys(ERROR_CATALOG).sort()).toEqual(
    Object.keys(EXPECTED).sort(),
  );
  for (const [code, entry] of Object.entries(ERROR_CATALOG))
    expect([
      code,
      entry.status === 503,
      entry.retryAfterS !== undefined,
    ]).toEqual([code, entry.status === 503, entry.status === 503]);
});

test("an AppError takes its status, retryability and Retry-After from the catalog, and WALLET_NOT_FOUND may be told it is a 404", () => {
  const busy = new AppError("WALLET_BUSY");
  expect([busy.status, busy.retryable, busy.retryAfterS, busy.code]).toEqual([
    503,
    true,
    1,
    "WALLET_BUSY",
  ]);
  expect(new AppError("WALLET_NOT_FOUND").status).toBe(422);
  expect(new AppError("WALLET_NOT_FOUND", { status: 404 }).status).toBe(404);
  expect(
    new AppError("INVALID_PAYLOAD", { detail: "amount: wrong" }).detail,
  ).toBe("amount: wrong");
});

const db = (
  kind: DbError["kind"],
  sqlstate?: string,
  message = "select * from wallets where id = 42 failed",
) => new DbError(kind, message, sqlstate, undefined, undefined);

test("a database error becomes the code of what it means, and its text never reaches the answer", () => {
  const cases: [DbError, ErrorCode][] = [
    [db("RETRY_TRANSACTION", "40P01"), "TRANSIENT_DB_ERROR"], // the retries are over: try again later
    [db("LOCK_TIMEOUT", "55P03"), "LOCK_TIMEOUT"],
    [db("TRANSIENT_INFRA", undefined), "DEPENDENCY_UNAVAILABLE"], // no connection, a pool that gave up
    [db("TRANSIENT_INFRA", "08006"), "DEPENDENCY_UNAVAILABLE"],
    [db("TRANSIENT_INFRA", "57P01"), "DEPENDENCY_UNAVAILABLE"],
    [db("TRANSIENT_INFRA", "57014"), "TRANSIENT_DB_ERROR"], // a statement that ran out of time
    [db("TRANSIENT_INFRA", "53300"), "TRANSIENT_DB_ERROR"],
    [db("INVARIANT", "23514"), "INTERNAL_INVARIANT_VIOLATION"],
    [db("UNKNOWN", "ZZ999"), "INTERNAL_ERROR"],
  ];
  for (const [error, code] of cases) {
    const mapped = toAppError(error);
    expect([error.kind, error.sqlstate, mapped.code]).toEqual([
      error.kind,
      error.sqlstate,
      code,
    ]);
    expect(JSON.stringify(mapped)).not.toContain("select * from wallets");
    expect(mapped.detail).toBeUndefined();
  }
});

test("the other sources: an AppError as it is, a ZodError and a body that does not parse are INVALID_PAYLOAD, an unknown route is ROUTE_NOT_FOUND, anything else INTERNAL_ERROR with no text of its own", () => {
  const own = new AppError("WALLET_BUSY");
  expect(toAppError(own)).toBe(own);
  expect(toAppError(new ZodError([])).code).toBe("INVALID_PAYLOAD");
  expect(
    toAppError(
      Object.assign(new Error("Unexpected token } in JSON at position 5"), {
        type: "entity.parse.failed",
        status: 400,
      }),
    ).code,
  ).toBe("INVALID_PAYLOAD");
  expect(
    toAppError(
      Object.assign(new Error("request entity too large"), {
        type: "entity.too.large",
        status: 413,
      }),
    ).code,
  ).toBe("INVALID_PAYLOAD");
  expect(
    toAppError(Object.assign(new Error("Cannot GET /nowhere"), { status: 404 }))
      .code,
  ).toBe("ROUTE_NOT_FOUND");
  const unknown = toAppError(
    new Error('relation "wallets" does not exist; password=hunter2'),
  );
  expect([
    unknown.code,
    unknown.status,
    unknown.retryable,
    unknown.detail,
  ]).toEqual(["INTERNAL_ERROR", 500, false, undefined]);
  expect(toAppError("a string").code).toBe("INTERNAL_ERROR");
  expect(toAppError(undefined).code).toBe("INTERNAL_ERROR");
});
