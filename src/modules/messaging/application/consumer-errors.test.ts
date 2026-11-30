import { expect, test } from "bun:test";
import { DbError } from "../../../database/db-error";
import {
  AppError,
  ERROR_CATALOG,
  type ErrorCode,
} from "../../../shared/errors";
import { InjectedFault } from "../../../shared/fault-injector";
import {
  classifyConsumerError,
  ERROR_CLASS,
  HandlerTimeoutError,
} from "./consumer-errors";

// What the consumer does with a failure depends on what the failure says about the message (DESIGN 6.7). One row per code of the catalog.
const ROWS: [ErrorCode, "BUSINESS" | "PERMANENT" | "TRANSIENT" | "UNKNOWN"][] =
  [
    ["WALLET_NOT_FOUND", "BUSINESS"],
    ["INVALID_PAYLOAD", "PERMANENT"],
    ["INVALID_MONEY", "PERMANENT"],
    ["INVALID_KIND", "PERMANENT"],
    ["MISSING_IDEMPOTENCY_KEY", "PERMANENT"],
    ["IDEMPOTENCY_CONFLICT", "PERMANENT"],
    ["EXTERNAL_TRANSACTION_CONFLICT", "PERMANENT"],
    ["MESSAGE_ID_CONFLICT", "PERMANENT"],
    ["INTERNAL_INVARIANT_VIOLATION", "PERMANENT"],
    ["LOCK_TIMEOUT", "TRANSIENT"],
    ["WALLET_BUSY", "TRANSIENT"],
    ["SERVICE_BUSY", "TRANSIENT"],
    ["TRANSIENT_DB_ERROR", "TRANSIENT"],
    ["DEPENDENCY_UNAVAILABLE", "TRANSIENT"],
    ["INTERNAL_ERROR", "UNKNOWN"],
    // codes that only an HTTP request can raise: the consumer never sees them, and if it ever did it would not know what to do
    ["INVALID_CURSOR", "UNKNOWN"],
    ["WALLET_ALREADY_EXISTS", "UNKNOWN"],
    ["TRANSACTION_NOT_FOUND", "UNKNOWN"],
    ["ROUTE_NOT_FOUND", "UNKNOWN"],
  ];

test.each(ROWS)("%s is %s, and keeps its code", (code, expected) => {
  expect(classifyConsumerError(new AppError(code))).toEqual({
    class: expected,
    errorCode: code,
  });
});

test("every code of the catalog has a class, and no class is for a code that does not exist", () => {
  const catalog: string[] = Object.keys(ERROR_CATALOG).sort();
  expect((ROWS.map(([code]) => code) as string[]).sort()).toEqual(catalog);
  expect(Object.keys(ERROR_CLASS).sort()).toEqual(catalog);
});

test("a database error is seen as the service sees it: contention and a dead server are transient, a rule broken is permanent, the rest is unknown", () => {
  const db = (
    kind: ConstructorParameters<typeof DbError>[0],
    sqlstate?: string,
  ) => new DbError(kind, "x", sqlstate, undefined, undefined);
  expect(classifyConsumerError(db("LOCK_TIMEOUT", "55P03"))).toEqual({
    class: "TRANSIENT",
    errorCode: "LOCK_TIMEOUT",
  });
  expect(classifyConsumerError(db("RETRY_TRANSACTION", "40P01"))).toEqual({
    class: "TRANSIENT",
    errorCode: "TRANSIENT_DB_ERROR",
  });
  expect(classifyConsumerError(db("TRANSIENT_INFRA"))).toEqual({
    class: "TRANSIENT",
    errorCode: "DEPENDENCY_UNAVAILABLE",
  });
  expect(classifyConsumerError(db("INVARIANT"))).toEqual({
    class: "PERMANENT",
    errorCode: "INTERNAL_INVARIANT_VIOLATION",
  });
  expect(classifyConsumerError(db("UNKNOWN", "ZZ999"))).toEqual({
    class: "UNKNOWN",
    errorCode: "INTERNAL_ERROR",
  });
});

test("anything that is not ours is unknown: a hook that failed on purpose, a TypeError, a string", () => {
  for (const error of [
    new InjectedFault("fail_before_commit"),
    new TypeError("x is not a function"),
    "boom",
    undefined,
    null,
  ]) {
    expect(classifyConsumerError(error)).toEqual({
      class: "UNKNOWN",
      errorCode: "INTERNAL_ERROR",
    });
  }
});

test("a handler that ran out of time is transient with its own code: it may still commit, and then the redelivery is a duplicate", () => {
  expect(classifyConsumerError(new HandlerTimeoutError(15_000))).toEqual({
    class: "TRANSIENT",
    errorCode: "HANDLER_TIMEOUT",
  });
});
