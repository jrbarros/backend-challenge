// What makes two requests the same request. The hash covers nine business fields (RFC 8785 canonical JSON, SHA-256, versioned `v1:`), never
// what travels with them; HTTP and the queue call the same function, so one request gives one hash through either door. The classification
// is the decision table of DESIGN 6.4: new, replay, or one of two conflicts.
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import type { MoneyProps } from "../../../shared/domain/money";
import type { SubmittedKind } from "./wager-transaction";

export interface BusinessFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: SubmittedKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const canonical = (value: unknown) => canonicalize(value) as string;

// The nine fields are picked one by one: anything else on the object (the key, the message id, timestamps, headers) is not part of the request.
// An absent reference is left out; `null` is not absent and gives another hash (the edge refuses it before it gets here).
export function businessHash(f: BusinessFields): string {
  const picked: Record<string, unknown> = {
    providerId: f.providerId,
    externalTransactionId: f.externalTransactionId,
    playerId: f.playerId,
    walletId: f.walletId,
    roundId: f.roundId,
    gameId: f.gameId,
    kind: f.kind,
    money: { amount: f.money.amount, currency: f.money.currency },
  };
  if (f.referenceExternalTransactionId !== undefined)
    picked.referenceExternalTransactionId = f.referenceExternalTransactionId;
  return `v1:${sha256(canonical(picked))}`;
}

// The hash of the inbox row: the key the message carries together with the request. Another key under the same message id is caught by it,
// and another message id with the same request is not mistaken for a conflict.
export function envelopeHash(
  idempotencyKey: string,
  businessHashValue: string,
): string {
  return `v1:${sha256(canonical({ idempotencyKey, businessHash: businessHashValue }))}`;
}

export interface StoredIdentity {
  id: string;
  idempotencyKey: string;
  externalTransactionId: string;
  payloadHash: string;
}

export type IdempotencyVerdict =
  | { kind: "NEW" }
  | { kind: "REPLAY"; existing: StoredIdentity }
  | {
      kind: "CONFLICT";
      code: "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT";
    };

const conflict = (
  code: "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT",
): IdempotencyVerdict => ({ kind: "CONFLICT", code });

// byKey and byExternal are what the database holds under the key and under the external id of the request, each looked up on its own, under
// the provider. The five cases: nothing; both in one row; each in a different row; only the key; only the external id.
export function classifyIdempotency(
  request: {
    idempotencyKey: string;
    externalTransactionId: string;
    payloadHash: string;
  },
  byKey: StoredIdentity | undefined,
  byExternal: StoredIdentity | undefined,
): IdempotencyVerdict {
  if (!byKey && !byExternal) return { kind: "NEW" };
  if (byKey && byExternal && byKey.id !== byExternal.id)
    return conflict("IDEMPOTENCY_CONFLICT");
  if (byKey)
    return byKey.payloadHash === request.payloadHash
      ? { kind: "REPLAY", existing: byKey }
      : conflict("IDEMPOTENCY_CONFLICT");
  // only the external id was found, under another key: the same transaction of the provider cannot be sent again under a new key
  return conflict("EXTERNAL_TRANSACTION_CONFLICT");
}

// The hash of the internal OPENING transaction of a wallet: it has no request, and its identity is the wallet.
export function openingHash(walletId: string): string {
  return `v1:${sha256(canonical({ opening: walletId }))}`;
}
