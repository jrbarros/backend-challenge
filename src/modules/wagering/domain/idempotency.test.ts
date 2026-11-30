import { expect, test } from "bun:test";
import {
  type BusinessFields,
  businessHash,
  classifyIdempotency,
  envelopeHash,
  openingHash,
  type StoredIdentity,
} from "./idempotency";

// The request of the README (section 9), the one every golden value below was computed from by an independent implementation (sorted keys,
// no spaces, SHA-256), before the code existed.
const fields = (o: Partial<BusinessFields> = {}): BusinessFields => ({
  providerId: "provider-a",
  externalTransactionId: "transaction-123",
  playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
  roundId: "round-987",
  gameId: "fortune-chimp",
  kind: "BET",
  money: { amount: "25.00", currency: "BRL" },
  ...o,
});
const GOLDEN =
  "v1:629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344";
const GOLDEN_WITH_REFERENCE =
  "v1:ef2cf81262659b967fd058d8c5c0ac159c37df00b3ea6b3683d9b42a1a6c8671";
const GOLDEN_ENVELOPE =
  "v1:c23619479e3a49142019c445408ba039a67d20068ff77d7ace924fd80e4a5130";

// U-I5
test("the hash starts with v1:, has 64 hex digits, and a fixed request gives a fixed value", () => {
  const hash = businessHash(fields());
  expect(hash).toMatch(/^v1:[0-9a-f]{64}$/);
  expect(hash).toBe(GOLDEN);
  expect(
    businessHash(fields({ referenceExternalTransactionId: "transaction-100" })),
  ).toBe(GOLDEN_WITH_REFERENCE);
});

// U-I1 (the hash side: another payload is another hash, which the classification then turns into a conflict)
test("every business field changes the hash", () => {
  const changes: Partial<BusinessFields>[] = [
    { providerId: "provider-b" },
    { externalTransactionId: "transaction-124" },
    { playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a2" },
    { walletId: "0192f291-27dd-7d3f-8071-5f8685deef38" },
    { roundId: "round-988" },
    { gameId: "other-game" },
    { kind: "WIN" },
    { money: { amount: "25.01", currency: "BRL" } },
    { money: { amount: "25.00", currency: "USD" } },
    { referenceExternalTransactionId: "x" },
  ];
  const hashes = new Set([
    businessHash(fields()),
    ...changes.map((c) => businessHash(fields(c))),
  ]);
  expect(hashes.size).toBe(changes.length + 1);
});

// U-I2
test("the hash does not depend on the order of the keys, at either level", () => {
  const a = fields();
  const reordered = {
    kind: "BET",
    money: { currency: "BRL", amount: "25.00" },
    gameId: a.gameId,
    roundId: a.roundId,
    walletId: a.walletId,
    playerId: a.playerId,
    externalTransactionId: a.externalTransactionId,
    providerId: a.providerId,
  } as BusinessFields;
  expect(businessHash(reordered)).toBe(businessHash(a));
});

// U-I3: what travels with a request is not part of it
test("header, message id, correlation id, timestamps and the idempotency key do not change the hash", () => {
  const transport = {
    idempotencyKey: "provider-a:transaction-123",
    messageId: "msg-1",
    correlationId: "c-1",
    occurredAt: "2026-11-29T10:00:00.000Z",
    receivedAt: new Date(),
    headers: { "idempotency-key": "x" },
  };
  expect(businessHash({ ...fields(), ...transport } as BusinessFields)).toBe(
    GOLDEN,
  );
  expect(
    businessHash({
      ...fields(),
      ...transport,
      idempotencyKey: "a-different-key",
      messageId: "msg-2",
    } as BusinessFields),
  ).toBe(GOLDEN);
});

// U-I4
test("an absent reference is omitted and equals the request without it; null is not absent and is not accepted by the type", () => {
  expect(
    businessHash(fields({ referenceExternalTransactionId: undefined })),
  ).toBe(GOLDEN);
  expect(
    businessHash(
      fields({ referenceExternalTransactionId: null as unknown as undefined }),
    ),
  ).not.toBe(GOLDEN);
});

// U-I8: the same request from the two doors
test("an HTTP-shaped request and an SQS-shaped one give the same hash", () => {
  const http = { ...fields(), kind: "BET" as const };
  const sqs = {
    messageId: "msg-123",
    type: "WagerTransactionRequested",
    occurredAt: "2026-07-29T15:00:00.000Z",
    data: { ...fields(), idempotencyKey: "provider-a:transaction-123" },
  };
  expect(businessHash(sqs.data)).toBe(businessHash(http));
});

test("the envelope hash of the inbox covers the key and the business hash, each alone", () => {
  expect(envelopeHash("provider-a:transaction-123", GOLDEN)).toBe(
    GOLDEN_ENVELOPE,
  );
  expect(envelopeHash("another-key", GOLDEN)).not.toBe(GOLDEN_ENVELOPE);
  expect(
    envelopeHash("provider-a:transaction-123", GOLDEN_WITH_REFERENCE),
  ).not.toBe(GOLDEN_ENVELOPE);
});

// U-I6, U-I7: the five rows of the table
const stored = (
  id: string,
  o: Partial<StoredIdentity> = {},
): StoredIdentity => ({
  id,
  idempotencyKey: "k-1",
  externalTransactionId: "e-1",
  payloadHash: GOLDEN,
  ...o,
});
const asked = (
  o: Partial<{
    idempotencyKey: string;
    externalTransactionId: string;
    payloadHash: string;
  }> = {},
) => ({
  idempotencyKey: "k-1",
  externalTransactionId: "e-1",
  payloadHash: GOLDEN,
  ...o,
});

test("classification 1: nothing stored is NEW", () => {
  expect(classifyIdempotency(asked(), undefined, undefined)).toEqual({
    kind: "NEW",
  });
});

test("classification 2: the key and the external id in the same row are a REPLAY with the same hash and IDEMPOTENCY_CONFLICT with another", () => {
  const row = stored("t-1");
  expect(classifyIdempotency(asked(), row, row)).toEqual({
    kind: "REPLAY",
    existing: row,
  });
  expect(
    classifyIdempotency(
      asked({ payloadHash: GOLDEN_WITH_REFERENCE }),
      row,
      row,
    ),
  ).toEqual({ kind: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
});

test("classification 3: the key in one row and the external id in another is IDEMPOTENCY_CONFLICT, whatever the hashes", () => {
  expect(
    classifyIdempotency(
      asked(),
      stored("t-1"),
      stored("t-2", { idempotencyKey: "k-2" }),
    ),
  ).toEqual({ kind: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
  expect(
    classifyIdempotency(
      asked(),
      stored("t-1", { payloadHash: GOLDEN }),
      stored("t-2", { idempotencyKey: "k-2", payloadHash: GOLDEN }),
    ),
  ).toEqual({ kind: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
});

test("classification 4: only the key found is a REPLAY with the same hash and IDEMPOTENCY_CONFLICT with another (U-I1)", () => {
  const row = stored("t-1");
  expect(classifyIdempotency(asked(), row, undefined)).toEqual({
    kind: "REPLAY",
    existing: row,
  });
  expect(
    classifyIdempotency(
      asked({ payloadHash: GOLDEN_WITH_REFERENCE }),
      row,
      undefined,
    ),
  ).toEqual({ kind: "CONFLICT", code: "IDEMPOTENCY_CONFLICT" });
});

// U-I7
test("classification 5: only the external id found, under another key, is EXTERNAL_TRANSACTION_CONFLICT even with an equal hash", () => {
  const row = stored("t-1", { idempotencyKey: "k-other" });
  expect(classifyIdempotency(asked(), undefined, row)).toEqual({
    kind: "CONFLICT",
    code: "EXTERNAL_TRANSACTION_CONFLICT",
  });
  expect(
    classifyIdempotency(
      asked({ payloadHash: GOLDEN_WITH_REFERENCE }),
      undefined,
      row,
    ),
  ).toEqual({ kind: "CONFLICT", code: "EXTERNAL_TRANSACTION_CONFLICT" });
});

test("the hash of an opening is v1: and the digest of its wallet, one per wallet", () => {
  expect(openingHash("w-1")).toMatch(/^v1:[0-9a-f]{64}$/);
  expect(openingHash("w-1")).toBe(openingHash("w-1"));
  expect(openingHash("w-1")).not.toBe(openingHash("w-2"));
});
