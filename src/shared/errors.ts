// What the service tells a caller when it cannot do what was asked, as a catalog: the code is the contract (stable, machine-readable), and
// each code says which HTTP status it has, and whether sending the same thing again can help (`retryable`). A 503 always says when to come
// back. Nothing here carries the text of an internal error: the driver's messages hold SQL and values, and stay in the logs of the failing
// layer. DESIGN 7 is the taxonomy; `REJECTED` outcomes (INSUFFICIENT_FUNDS and the other business codes) are not errors but results, and
// are not in this catalog.
import { ZodError } from "zod";
import { DbError } from "../database/db-error";

export type ErrorCode =
  | "INVALID_PAYLOAD"
  | "INVALID_MONEY"
  | "MISSING_IDEMPOTENCY_KEY"
  | "INVALID_KIND"
  | "INVALID_CURSOR"
  | "IDEMPOTENCY_CONFLICT"
  | "EXTERNAL_TRANSACTION_CONFLICT"
  | "MESSAGE_ID_CONFLICT"
  | "WALLET_ALREADY_EXISTS"
  | "WALLET_NOT_FOUND"
  | "TRANSACTION_NOT_FOUND"
  | "ROUTE_NOT_FOUND"
  | "LOCK_TIMEOUT"
  | "DEPENDENCY_UNAVAILABLE"
  | "TRANSIENT_DB_ERROR"
  | "WALLET_BUSY"
  | "SERVICE_BUSY"
  | "INTERNAL_INVARIANT_VIOLATION"
  | "INTERNAL_ERROR";

export interface CatalogEntry {
  status: number;
  retryable: boolean;
  retryAfterS?: number;
}

const bad = (status: number): CatalogEntry => ({ status, retryable: false });
const later: CatalogEntry = { status: 503, retryable: true, retryAfterS: 1 };

export const ERROR_CATALOG: Record<ErrorCode, CatalogEntry> = {
  INVALID_PAYLOAD: bad(400),
  INVALID_MONEY: bad(400),
  MISSING_IDEMPOTENCY_KEY: bad(400),
  INVALID_KIND: bad(400),
  INVALID_CURSOR: bad(400),
  IDEMPOTENCY_CONFLICT: bad(409),
  EXTERNAL_TRANSACTION_CONFLICT: bad(409),
  MESSAGE_ID_CONFLICT: bad(409), // the queue only: one message id carrying two different requests
  WALLET_ALREADY_EXISTS: bad(409),
  WALLET_NOT_FOUND: bad(422), // 422 when a transaction names a wallet that is not there (nothing is stored); the GET routes say 404
  TRANSACTION_NOT_FOUND: bad(404),
  ROUTE_NOT_FOUND: bad(404),
  LOCK_TIMEOUT: later,
  DEPENDENCY_UNAVAILABLE: later,
  TRANSIENT_DB_ERROR: later,
  WALLET_BUSY: later,
  SERVICE_BUSY: later,
  INTERNAL_INVARIANT_VIOLATION: bad(500),
  INTERNAL_ERROR: bad(500),
};

export class AppError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterS?: number;
  readonly detail?: string;

  constructor(
    readonly code: ErrorCode,
    o: { status?: number; detail?: string } = {},
  ) {
    super(code);
    const entry = ERROR_CATALOG[code];
    this.name = "AppError";
    this.status = o.status ?? entry.status;
    this.retryable = entry.retryable;
    this.retryAfterS = entry.retryAfterS;
    this.detail = o.detail;
  }
}

function fromDatabase(e: DbError): AppError {
  switch (e.kind) {
    case "RETRY_TRANSACTION":
      return new AppError("TRANSIENT_DB_ERROR"); // the three runs were not enough: try again later
    case "LOCK_TIMEOUT":
      return new AppError("LOCK_TIMEOUT");
    case "TRANSIENT_INFRA":
      // no connection, a pool that gave up, a server going away or not accepting: the dependency is out; a statement that ran out of time or a
      // server short of resources is a transient failure of the database itself
      return new AppError(
        e.sqlstate === undefined ||
          e.sqlstate.startsWith("08") ||
          e.sqlstate.startsWith("57P")
          ? "DEPENDENCY_UNAVAILABLE"
          : "TRANSIENT_DB_ERROR",
      );
    case "INVARIANT":
      return new AppError("INTERNAL_INVARIANT_VIOLATION");
    default:
      return new AppError("INTERNAL_ERROR");
  }
}

// Anything thrown, as the AppError the caller sees. The text of an error that is not ours never goes with it.
export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof DbError) return fromDatabase(e);
  if (e instanceof ZodError) return new AppError("INVALID_PAYLOAD");
  const x = e as
    | { status?: unknown; statusCode?: unknown; type?: unknown }
    | null
    | undefined;
  const status =
    typeof x?.status === "number"
      ? x.status
      : typeof x?.statusCode === "number"
        ? x.statusCode
        : undefined;
  // the body parser of Express (invalid JSON, a body too large, another content type) and Nest's own 400
  if (
    (typeof x?.type === "string" && x.type.startsWith("entity.")) ||
    status === 400 ||
    status === 413 ||
    status === 415
  )
    return new AppError("INVALID_PAYLOAD");
  if (status === 404) return new AppError("ROUTE_NOT_FOUND");
  return new AppError("INTERNAL_ERROR");
}
