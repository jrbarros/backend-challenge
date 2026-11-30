// What the consumer does with a message that failed depends on what the failure says about the message, never on how it was raised (DESIGN 6.7):
//   BUSINESS   an answer, not a failure: acknowledge it.
//   PERMANENT  this message will never work as it is: send it to the dead letters, with the code, and acknowledge it.
//   TRANSIENT  the world was not ready (a lock, a busy wallet, a dependency): try again later, and do not count it against the message.
//   UNKNOWN    nobody classified it: try again later, and count it: a message that keeps failing for a reason nobody knows ends in the dead letters.
// The table is over every code of the catalog, so a new code cannot be added without deciding which of these it is.
import { toAppError, type ErrorCode } from "../../../shared/errors";

export type ErrorClass = "BUSINESS" | "PERMANENT" | "TRANSIENT" | "UNKNOWN";

// A handler that did not finish in time. It may still commit later; the redelivery of the message is then a duplicate, answered by the inbox.
export class HandlerTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`the handler did not finish in ${timeoutMs} ms`);
    this.name = "HandlerTimeoutError";
  }
}

export const ERROR_CLASS: Record<ErrorCode, ErrorClass> = {
  WALLET_NOT_FOUND: "BUSINESS",
  INVALID_PAYLOAD: "PERMANENT",
  INVALID_MONEY: "PERMANENT",
  INVALID_KIND: "PERMANENT",
  MISSING_IDEMPOTENCY_KEY: "PERMANENT",
  IDEMPOTENCY_CONFLICT: "PERMANENT",
  EXTERNAL_TRANSACTION_CONFLICT: "PERMANENT",
  MESSAGE_ID_CONFLICT: "PERMANENT",
  INTERNAL_INVARIANT_VIOLATION: "PERMANENT", // its FAILED row was written by the use case: a redelivery would only find it
  LOCK_TIMEOUT: "TRANSIENT",
  WALLET_BUSY: "TRANSIENT",
  SERVICE_BUSY: "TRANSIENT",
  TRANSIENT_DB_ERROR: "TRANSIENT",
  DEPENDENCY_UNAVAILABLE: "TRANSIENT",
  INTERNAL_ERROR: "UNKNOWN",
  // the codes of HTTP only: a message of the queue cannot raise them, and if one did, nothing here knows what it means
  INVALID_CURSOR: "UNKNOWN",
  WALLET_ALREADY_EXISTS: "UNKNOWN",
  TRANSACTION_NOT_FOUND: "UNKNOWN",
  ROUTE_NOT_FOUND: "UNKNOWN",
};

// Anything that was thrown, seen as the service sees it (a DbError becomes its AppError, a thing nobody mapped becomes INTERNAL_ERROR).
export function classifyConsumerError(error: unknown): {
  class: ErrorClass;
  errorCode: string;
} {
  if (error instanceof HandlerTimeoutError)
    return { class: "TRANSIENT", errorCode: "HANDLER_TIMEOUT" };
  const app = toAppError(error);
  return { class: ERROR_CLASS[app.code], errorCode: app.code };
}
