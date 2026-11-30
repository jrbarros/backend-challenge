// What an error of the database means to the service, by its SQLSTATE. Pure: no driver, only the code the driver reports.
//   RETRY_TRANSACTION  a deadlock or a serialization failure: run the whole transaction again, new, a few times (never in the request that
//                      is already waiting on a lock)
//   LOCK_TIMEOUT       the lock did not come in time: 503 with Retry-After, never retried here, so the wait is not multiplied
//   TRANSIENT_INFRA    the database or the connection is not usable now: 503, and the circuit breaker is told
//   INVARIANT          a rule of the schema or a guard refused what the service tried: a bug that is known, persisted as FAILED
//   UNKNOWN            anything else: 500, not persisted, `retryable: false`. Numeric overflow (22003) is here on purpose: the policy
//                      keeps it from happening, and an unknown code must never become a permanent FAILED row
export type DbFailure =
  | "RETRY_TRANSACTION"
  | "LOCK_TIMEOUT"
  | "TRANSIENT_INFRA"
  | "INVARIANT"
  | "UNKNOWN";

export function classifySqlState(code: string | undefined): DbFailure {
  if (!code) return "UNKNOWN";
  if (code === "40P01" || code === "40001") return "RETRY_TRANSACTION";
  if (code === "55P03") return "LOCK_TIMEOUT";
  if (
    code === "57014" ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03" ||
    code.startsWith("08") ||
    code.startsWith("53")
  )
    return "TRANSIENT_INFRA";
  if (
    code === "23514" ||
    code === "P0001" ||
    code === "23503" ||
    code === "23001"
  )
    return "INVARIANT";
  return "UNKNOWN";
}

// A unique violation (23505) means three different things by the constraint behind it.
export function classifyUniqueViolation(
  constraint: string | undefined,
): "IDEMPOTENCY" | "SINGLE_REVERSAL" | "INVARIANT" {
  if (
    constraint === "uq_tx_provider_key" ||
    constraint === "uq_tx_provider_external"
  )
    return "IDEMPOTENCY";
  if (constraint === "uq_tx_single_reversal") return "SINGLE_REVERSAL";
  return "INVARIANT";
}
