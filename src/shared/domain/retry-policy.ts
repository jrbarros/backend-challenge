// How long things wait, as pure functions of the numbers they are given (time and randomness come in as arguments, so a test has them fixed).
// The numbers themselves (the TTL, the backoff base and cap, the grace) are configuration of the service.

export interface PendingTimings {
  ttlMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
}

// The wait before the worker looks again at a pending transaction: the base doubled for each attempt, up to the cap, with "equal jitter"
// (between half of the delay and all of it) so that the transactions that went pending together do not all come back together.
// `attempt` counts the looks that found nothing, from 0.
export function pendingBackoffMs(
  attempt: number,
  t: PendingTimings,
  rng: () => number,
): number {
  const delay = Math.min(t.backoffBaseMs * 2 ** attempt, t.backoffCapMs);
  return Math.round(delay / 2 + rng() * (delay / 2));
}

// The deadline is absolute and in time, not in attempts: a count of attempts has to add up to the deadline it is meant to approximate, and
// a backoff with jitter and a cap does not add up to it exactly.
export function pendingExpiresAt(createdAt: Date, ttlMs: number): Date {
  return new Date(createdAt.getTime() + ttlMs);
}

// After the service was blind (an outage) the waiting transactions get at least `graceMs` more, so that a reference that sat in the queue
// during the outage can arrive before the deadline that passed meanwhile is held against them. A far deadline is left alone.
export function withRecoveryGrace(
  expiresAt: Date,
  now: Date,
  graceMs: number,
): Date {
  return new Date(Math.max(expiresAt.getTime(), now.getTime() + graceMs));
}

export type ReferenceState = "ABSENT" | "NON_TERMINAL" | "TERMINAL";

// What the worker does with a pending transaction. The reference is judged BEFORE the deadline: a reference that has finished resolves the
// transaction even after `expiresAt`, because it did arrive; only a reference that is absent (REFERENCE_NOT_FOUND) or still waiting itself
// (REFERENCE_NOT_READY) is held against the transaction once the time is up.
export function expiryOutcome(
  now: Date,
  expiresAt: Date,
  reference: ReferenceState,
): "RESOLVE" | "KEEP_WAITING" | "REJECT_NOT_FOUND" | "REJECT_NOT_READY" {
  if (reference === "TERMINAL") return "RESOLVE";
  if (now.getTime() < expiresAt.getTime()) return "KEEP_WAITING";
  return reference === "ABSENT" ? "REJECT_NOT_FOUND" : "REJECT_NOT_READY";
}

const TRANSIENT_BACKOFF_SECONDS = [2, 4, 8, 16, 32, 60, 60, 60] as const;

// The visibility delay of a message after its n-th failure of its own (n from 1): 2, 4, 8, 16, 32 and then 60 seconds.
export function transientBackoffSeconds(failures: number): number {
  if (!Number.isInteger(failures) || failures < 1)
    throw new RangeError(`failures counts from 1, got ${failures}`);
  return TRANSIENT_BACKOFF_SECONDS[failures - 1] ?? 60;
}
