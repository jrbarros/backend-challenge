import { expect, test } from "bun:test";
import { Money } from "../../../shared/domain/money";
import { AppError, type ErrorCode } from "../../../shared/errors";
import { businessHash } from "../domain/idempotency";
import { parseSubmit } from "./wagering.schemas";

const PLAYER = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1";
const WALLET = "0192f291-27dd-7d3f-8071-5f8685deef37";
const body = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  providerId: "provider-a",
  externalTransactionId: "transaction-123",
  playerId: PLAYER,
  walletId: WALLET,
  roundId: "round-987",
  gameId: "fortune-chimp",
  kind: "BET",
  money: { amount: "25.00", currency: "BRL" },
  ...o,
});
const KEY = "provider-a:transaction-123";
const run = (b: unknown, header: string | undefined): ErrorCode | "ok" => {
  try {
    parseSubmit(b, header);
    return "ok";
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
};
const codeOf = (b: unknown): ErrorCode | "ok" => run(b, KEY);

test("a request of the README parses into the command: the key from the header, the money as Money, and the hash of the nine fields", () => {
  const cmd = parseSubmit(body(), KEY);
  expect(cmd).toMatchObject({
    providerId: "provider-a",
    externalTransactionId: "transaction-123",
    idempotencyKey: KEY,
    playerId: PLAYER,
    walletId: WALLET,
    roundId: "round-987",
    gameId: "fortune-chimp",
    kind: "BET",
  });
  expect(cmd.money).toBeInstanceOf(Money);
  expect(cmd.money.toJSON()).toEqual({ amount: "25.00", currency: "BRL" });
  expect(cmd.referenceExternalTransactionId).toBeUndefined();
  expect(cmd.payloadHash).toBe(
    businessHash({
      providerId: "provider-a",
      externalTransactionId: "transaction-123",
      playerId: PLAYER,
      walletId: WALLET,
      roundId: "round-987",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "25.00", currency: "BRL" },
    }),
  );
});

test("the header is the key and is not part of the hash: another header, the same request, the same hash", () => {
  const a = parseSubmit(body(), "key-one");
  const b = parseSubmit(body(), "key-two");
  expect([a.idempotencyKey, b.idempotencyKey]).toEqual(["key-one", "key-two"]);
  expect(a.payloadHash).toBe(b.payloadHash);
});

test("an amount that is not the contract is INVALID_MONEY, whatever is wrong with it", () => {
  for (const amount of [
    "NaN",
    "Infinity",
    "1e3",
    "",
    "-1.00",
    "1.001",
    "1.0",
    "1",
    "01.00",
    "25.5",
    " 25.00",
  ])
    expect(codeOf(body({ money: { amount, currency: "BRL" } }))).toBe(
      "INVALID_MONEY",
    );
  for (const amount of [25, 25.5, null, {}, true])
    expect(codeOf(body({ money: { amount, currency: "BRL" } }))).toBe(
      "INVALID_MONEY",
    );
  expect(codeOf(body({ money: { amount: "25.00", currency: "brl" } }))).toBe(
    "INVALID_MONEY",
  );
  expect(codeOf(body({ money: { amount: "25.00" } }))).toBe("INVALID_MONEY");
  expect(codeOf(body({ money: "25.00 BRL" }))).toBe("INVALID_MONEY");
  expect(
    codeOf(
      body({ money: { amount: "25.00", currency: "BRL", rounding: "up" } }),
    ),
  ).toBe("INVALID_MONEY");
  expect(codeOf(body({ money: undefined }))).toBe("INVALID_MONEY");
});

test("the amount must be above zero, except for a LOSS, which carries the bet as information", () => {
  for (const kind of ["BET", "WIN", "REFUND", "ROLLBACK"]) {
    expect(
      codeOf(
        body({
          kind,
          money: { amount: "0.00", currency: "BRL" },
          referenceExternalTransactionId: "x",
        }),
      ),
    ).toBe("INVALID_MONEY");
  }
  expect(
    codeOf(body({ kind: "LOSS", money: { amount: "0.00", currency: "BRL" } })),
  ).toBe("ok");
  expect(
    codeOf(body({ kind: "LOSS", money: { amount: "10.00", currency: "BRL" } })),
  ).toBe("ok");
});

test("the kind is one of the five: OPENING is INVALID_KIND, and so is anything else or nothing", () => {
  for (const kind of ["OPENING", "TRANSFER", "bet", "", null, 7, undefined])
    expect(codeOf(body({ kind }))).toBe("INVALID_KIND");
  for (const kind of ["BET", "WIN", "LOSS"])
    expect(codeOf(body({ kind }))).toBe("ok");
});

test("a REFUND or a ROLLBACK has to say what it reverses", () => {
  for (const kind of ["REFUND", "ROLLBACK"]) {
    expect(codeOf(body({ kind }))).toBe("INVALID_PAYLOAD");
    expect(
      codeOf(body({ kind, referenceExternalTransactionId: "bet-1" })),
    ).toBe("ok");
  }
});

test("the body is a closed object: an unknown field, a null reference, a body that is not an object are INVALID_PAYLOAD", () => {
  expect(codeOf(body({ surprise: 1 }))).toBe("INVALID_PAYLOAD");
  expect(codeOf(body({ referenceExternalTransactionId: null }))).toBe(
    "INVALID_PAYLOAD",
  );
  for (const bad of ["text", 7, null, undefined, [], [body()]])
    expect(codeOf(bad)).toBe("INVALID_PAYLOAD");
  for (const field of [
    "providerId",
    "externalTransactionId",
    "playerId",
    "walletId",
    "roundId",
    "gameId",
  ])
    expect(codeOf(body({ [field]: undefined }))).toBe("INVALID_PAYLOAD");
});

test("ids are lowercase UUIDs, and a text field has a length and no control character, the NUL byte first of all", () => {
  for (const field of ["playerId", "walletId"]) {
    expect(codeOf(body({ [field]: PLAYER.toUpperCase() }))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(codeOf(body({ [field]: "not-a-uuid" }))).toBe("INVALID_PAYLOAD");
    expect(codeOf(body({ [field]: `${PLAYER}\u0000` }))).toBe(
      "INVALID_PAYLOAD",
    );
  }
  const limits: [string, number][] = [
    ["providerId", 64],
    ["externalTransactionId", 128],
    ["roundId", 64],
    ["gameId", 64],
  ];
  for (const [field, max] of limits) {
    expect(codeOf(body({ [field]: "x".repeat(max) }))).toBe("ok");
    expect(codeOf(body({ [field]: "x".repeat(max + 1) }))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(codeOf(body({ [field]: "" }))).toBe("INVALID_PAYLOAD");
    for (const control of ["\u0000", "\u0001", "\n", "\t", "\u007f"])
      expect(codeOf(body({ [field]: `a${control}b` }))).toBe("INVALID_PAYLOAD");
  }
  expect(
    codeOf(
      body({ kind: "REFUND", referenceExternalTransactionId: "x".repeat(129) }),
    ),
  ).toBe("INVALID_PAYLOAD");
  expect(
    codeOf(
      body({ kind: "REFUND", referenceExternalTransactionId: "a\u0000b" }),
    ),
  ).toBe("INVALID_PAYLOAD");
});

test("the Idempotency-Key header is required, up to 255 characters, with no control character", () => {
  expect(run(body(), undefined)).toBe("MISSING_IDEMPOTENCY_KEY");
  expect(run(body(), "")).toBe("MISSING_IDEMPOTENCY_KEY");
  expect(run(body(), "k".repeat(255))).toBe("ok");
  expect(run(body(), "k".repeat(256))).toBe("INVALID_PAYLOAD");
  for (const control of ["\u0000", "\u0001", "\n"])
    expect(run(body(), `a${control}b`)).toBe("INVALID_PAYLOAD");
});

test("the detail says which fields are wrong and never repeats a value", () => {
  try {
    parseSubmit(
      body({
        walletId: "SECRET-WALLET",
        money: { amount: "1.001", currency: "BRL" },
      }),
      KEY,
    );
    expect.unreachable();
  } catch (error) {
    const detail = (error as AppError).detail ?? "";
    expect(detail).toContain("walletId");
    expect(detail).not.toContain("SECRET-WALLET");
    expect(detail).not.toContain("1.001");
  }
});
