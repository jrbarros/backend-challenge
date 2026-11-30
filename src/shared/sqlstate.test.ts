import { expect, test } from "bun:test";
import { classifySqlState, classifyUniqueViolation } from "./sqlstate";

// What the service does with an error of the database depends on this table, so each row is a decision: retry it in a new transaction, answer
// 503 now, call it a transient failure of the infrastructure, persist it as FAILED, or treat it as a bug we know nothing about.
test.each([
  ["40P01", "RETRY_TRANSACTION"], // deadlock detected
  ["40001", "RETRY_TRANSACTION"], // serialization failure
  ["55P03", "LOCK_TIMEOUT"], // lock_timeout: 503 with Retry-After, never retried inside the request
  ["57014", "TRANSIENT_INFRA"], // statement_timeout or cancel
  ["57P01", "TRANSIENT_INFRA"], // admin shutdown
  ["57P02", "TRANSIENT_INFRA"],
  ["57P03", "TRANSIENT_INFRA"], // cannot connect now
  ["08006", "TRANSIENT_INFRA"], // connection failure
  ["08001", "TRANSIENT_INFRA"],
  ["53300", "TRANSIENT_INFRA"], // too many connections
  ["53200", "TRANSIENT_INFRA"], // out of memory
  ["23514", "INVARIANT"], // a check constraint, the deferred balance check included
  ["P0001", "INVARIANT"], // raise exception
  ["23503", "INVARIANT"], // a foreign key
  ["23001", "INVARIANT"], // a guard trigger: terminal state, append-only
  ["22003", "UNKNOWN"], // numeric overflow: the policy keeps it from happening, and it is not a reason to persist FAILED
  ["ZZ999", "UNKNOWN"], // a code nobody knows
  ["23505", "UNKNOWN"], // a unique violation depends on which constraint: classifyUniqueViolation decides
  ["42501", "UNKNOWN"], // a missing grant is a deployment bug, not a retry
])("classifySqlState(%s) is %s", (code, kind) => {
  expect(classifySqlState(code)).toBe(
    kind as ReturnType<typeof classifySqlState>,
  );
});

test("classifySqlState of nothing is UNKNOWN", () => {
  expect(classifySqlState(undefined)).toBe("UNKNOWN");
  expect(classifySqlState("")).toBe("UNKNOWN");
});

test("a unique violation is read by the name of the constraint: the two idempotency keys, the single reversal, or an invariant", () => {
  expect(classifyUniqueViolation("uq_tx_provider_key")).toBe("IDEMPOTENCY");
  expect(classifyUniqueViolation("uq_tx_provider_external")).toBe(
    "IDEMPOTENCY",
  );
  expect(classifyUniqueViolation("uq_tx_single_reversal")).toBe(
    "SINGLE_REVERSAL",
  );
  expect(classifyUniqueViolation("uq_ledger_wallet_version")).toBe("INVARIANT");
  expect(classifyUniqueViolation("uq_wallet_player_currency")).toBe(
    "INVARIANT",
  );
  expect(classifyUniqueViolation(undefined)).toBe("INVARIANT");
});
