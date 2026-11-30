// An error of the database (or of the way to it) seen by what it means to the service, not by the driver that raised it. The kind is the one
// of src/shared/sqlstate.ts; `sqlstate` and `constraint` are kept for the places that need the exact name (the unique violation of the
// single-reversal index, for one).
import { classifySqlState, type DbFailure } from "../shared/sqlstate";

export class DbError extends Error {
  constructor(
    readonly kind: DbFailure,
    message: string,
    readonly sqlstate: string | undefined,
    readonly constraint: string | undefined,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "DbError";
  }
}

// The codes Node gives when the socket is the problem: no SQLSTATE exists, and some of them are five capital letters like one.
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
// What the driver and the pool say, in words, when there is no usable connection (a frozen server shows up as one of the timeouts).
const NO_CONNECTION = [
  /connection terminated/i,
  /connection ended unexpectedly/i,
  /timeout acquiring a connection/i,
  /query read timeout/i,
  /timeout expired/i,
  /connection timeout/i,
  /client has encountered a connection error/i,
  // What knex says when its BEGIN failed on a dead or frozen connection and the rollback it then tries finds the transaction over: the
  // original error is lost inside knex, and a transaction that never got to run its first statement is a connection problem.
  /transaction query already complete/i,
];
const SQLSTATE = /^[0-9A-Z]{5}$/;

const codeOf = (e: unknown): string | undefined =>
  typeof (e as { code?: unknown })?.code === "string"
    ? (e as { code: string }).code
    : undefined;
const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

// Does this look like something the database or the connection raised? An error of the caller (a business error, a domain error) does not,
// and must pass through a transaction untouched.
export function isDatabaseError(e: unknown): boolean {
  if (e instanceof DbError) return true;
  const code = codeOf(e);
  if (code !== undefined && (NETWORK_CODES.has(code) || SQLSTATE.test(code)))
    return true;
  return (
    NO_CONNECTION.some((re) => re.test(messageOf(e))) ||
    (e as { name?: string })?.name === "KnexTimeoutError" ||
    (e as { name?: string })?.name === "TimeoutError"
  );
}

export function toDbError(e: unknown): DbError {
  if (e instanceof DbError) return e;
  const code = codeOf(e);
  const network = code !== undefined && NETWORK_CODES.has(code);
  const sqlstate =
    !network && code !== undefined && SQLSTATE.test(code) ? code : undefined;
  const kind: DbFailure = sqlstate
    ? classifySqlState(sqlstate)
    : network || isDatabaseError(e)
      ? "TRANSIENT_INFRA"
      : "UNKNOWN";
  return new DbError(
    kind,
    messageOf(e),
    sqlstate,
    (e as { constraint?: string })?.constraint,
    e,
  );
}

// A rule of the schema or of our own checks (an update that touched another number of rows than one) that the service finds broken: what
// persists a FAILED row and answers 500, never a retry.
export const invariantViolation = (message: string): DbError =>
  new DbError("INVARIANT", message, undefined, undefined, undefined);
