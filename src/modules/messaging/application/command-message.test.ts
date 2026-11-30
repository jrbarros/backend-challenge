import { expect, test } from "bun:test";
import { AppError } from "../../../shared/errors";
import { businessHash, envelopeHash } from "../../wagering/domain/idempotency";
import { parseSubmit } from "../../wagering/http/wagering.schemas";
import { parseCommandMessage } from "./command-message";

// The message of README section 10, as it is written there.
const EXAMPLE = {
  messageId: "msg-123",
  type: "WagerTransactionRequested",
  occurredAt: "2026-07-29T15:00:00.000Z",
  data: {
    providerId: "provider-a",
    externalTransactionId: "transaction-123",
    idempotencyKey: "provider-a:transaction-123",
    playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
    roundId: "round-987",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "25.00", currency: "BRL" },
  },
};
const parse = (message: unknown) =>
  parseCommandMessage(
    typeof message === "string" ? message : JSON.stringify(message),
  );
const codeOf = (message: unknown): string | undefined => {
  try {
    parse(message);
  } catch (error) {
    return error instanceof AppError
      ? error.code
      : `not an AppError: ${String(error)}`;
  }
  return undefined;
};
const withData = (change: Record<string, unknown>) => ({
  ...EXAMPLE,
  data: { ...EXAMPLE.data, ...change },
});

test("the example of the README parses: the message id, the command with its key, and the envelope hash", () => {
  const { messageId, cmd, envelopeHash: hash } = parse(EXAMPLE);
  expect(messageId).toBe("msg-123");
  expect([
    cmd.providerId,
    cmd.externalTransactionId,
    cmd.idempotencyKey,
    cmd.kind,
    cmd.money.toJSON(),
  ]).toEqual([
    "provider-a",
    "transaction-123",
    "provider-a:transaction-123",
    "BET",
    { amount: "25.00", currency: "BRL" },
  ]);
  expect(hash).toBe(
    envelopeHash("provider-a:transaction-123", cmd.payloadHash),
  );
});

// U-I8 across the real parsers: one request, two doors, one hash.
test("the same request through HTTP and through the queue has the same business hash", () => {
  const { messageId: _id, type: _type, occurredAt: _at, data } = EXAMPLE;
  const { idempotencyKey, ...body } = data;
  const http = parseSubmit(body, idempotencyKey);
  expect(parse(EXAMPLE).cmd.payloadHash).toBe(http.payloadHash);
  expect(http.payloadHash).toBe(businessHash({ ...body, kind: "BET" }));
});

test("what travels with the request is not part of it: the message id, the time and the order of the keys do not change the hash", () => {
  const other = {
    data: EXAMPLE.data,
    occurredAt: "2030-01-01T00:00:00.000Z",
    type: EXAMPLE.type,
    messageId: "msg-another",
  };
  expect(parse(other).cmd.payloadHash).toBe(parse(EXAMPLE).cmd.payloadHash);
  expect(parse(other).envelopeHash).toBe(parse(EXAMPLE).envelopeHash);
});

test("another idempotency key is another envelope hash, with the same business hash", () => {
  const other = parse(
    withData({ idempotencyKey: "provider-a:transaction-123-bis" }),
  );
  expect(other.cmd.payloadHash).toBe(parse(EXAMPLE).cmd.payloadHash);
  expect(other.envelopeHash).not.toBe(parse(EXAMPLE).envelopeHash);
});

test("a message that is not JSON, or not an object, is INVALID_PAYLOAD", () => {
  for (const body of ["", '{"messageId": ', "null", "[]", '"msg"', "42"])
    expect(codeOf(body), body).toBe("INVALID_PAYLOAD");
});

test("the envelope is strict: an unknown type, an unknown field, a missing part, a bad time and a bad message id are INVALID_PAYLOAD", () => {
  expect(codeOf({ ...EXAMPLE, type: "WagerTransactionCancelled" })).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf({ ...EXAMPLE, priority: 1 })).toBe("INVALID_PAYLOAD");
  expect(codeOf({ ...EXAMPLE, occurredAt: "yesterday" })).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf({ ...EXAMPLE, messageId: "" })).toBe("INVALID_PAYLOAD");
  expect(codeOf({ ...EXAMPLE, messageId: "m".repeat(129) })).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf({ ...EXAMPLE, messageId: "msg\u0000-1" })).toBe(
    "INVALID_PAYLOAD",
  );
  const { data: _data, ...noData } = EXAMPLE;
  expect(codeOf(noData)).toBe("INVALID_PAYLOAD");
  expect(codeOf({ ...EXAMPLE, data: null })).toBe("INVALID_PAYLOAD");
  expect(codeOf({ ...EXAMPLE, data: [] })).toBe("INVALID_PAYLOAD");
});

test("the data is as strict as the body of HTTP: an unknown field, no key, a long key, an uppercase uuid and a null reference are INVALID_PAYLOAD", () => {
  expect(codeOf(withData({ bonus: true }))).toBe("INVALID_PAYLOAD");
  expect(codeOf(withData({ idempotencyKey: undefined }))).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf(withData({ idempotencyKey: "k".repeat(256) }))).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf(withData({ idempotencyKey: "" }))).toBe("INVALID_PAYLOAD");
  expect(
    codeOf(withData({ walletId: EXAMPLE.data.walletId.toUpperCase() })),
  ).toBe("INVALID_PAYLOAD");
  expect(codeOf(withData({ referenceExternalTransactionId: null }))).toBe(
    "INVALID_PAYLOAD",
  );
  expect(codeOf(withData({ roundId: "round\u0000" }))).toBe("INVALID_PAYLOAD");
});

test("OPENING is INVALID_KIND and a bad money is INVALID_MONEY, with the same codes as the HTTP door", () => {
  expect(codeOf(withData({ kind: "OPENING" }))).toBe("INVALID_KIND");
  expect(codeOf(withData({ kind: "bet" }))).toBe("INVALID_KIND");
  for (const money of [
    { amount: "1.5", currency: "BRL" },
    { amount: 25, currency: "BRL" },
    { amount: "-1.00", currency: "BRL" },
    { amount: "1.00", currency: "brl" },
    { amount: "1.00" },
    "25.00",
  ]) {
    expect(codeOf(withData({ money })), JSON.stringify(money)).toBe(
      "INVALID_MONEY",
    );
  }
});

test("the rules of the contract that do not fit a field hold here too: a BET above zero, a LOSS may be zero, a reversal names its reference", () => {
  expect(codeOf(withData({ money: { amount: "0.00", currency: "BRL" } }))).toBe(
    "INVALID_MONEY",
  );
  expect(
    codeOf(
      withData({ kind: "LOSS", money: { amount: "0.00", currency: "BRL" } }),
    ),
  ).toBeUndefined();
  expect(codeOf(withData({ kind: "REFUND" }))).toBe("INVALID_PAYLOAD");
  expect(
    codeOf(
      withData({ kind: "ROLLBACK", referenceExternalTransactionId: "bet-1" }),
    ),
  ).toBeUndefined();
});

test("the text of an error never repeats a value of the message", () => {
  try {
    parse(
      withData({
        money: { amount: "31337.123", currency: "BRL" },
        roundId: "secret-round-xyz",
        bonus: "secret-bonus",
      }),
    );
  } catch (error) {
    expect(JSON.stringify((error as AppError).detail ?? "")).not.toMatch(
      /31337|secret/,
    );
  }
});
