import { expect, test } from "bun:test";
import { AppError, type ErrorCode } from "../../../shared/errors";
import { parseCreateWallet, parseUuidParam } from "./wallet.schemas";

const PLAYER = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1";
const code = (f: () => unknown): ErrorCode | "ok" => {
  try {
    f();
    return "ok";
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
};
const create = (o: Record<string, unknown> = {}) => ({
  playerId: PLAYER,
  initialBalance: { amount: "1000.00", currency: "BRL" },
  ...o,
});

test("a wallet is created from a player and an initial balance, zero included", () => {
  const cmd = parseCreateWallet(create());
  expect([cmd.playerId, cmd.initialBalance.toJSON()]).toEqual([
    PLAYER,
    { amount: "1000.00", currency: "BRL" },
  ]);
  expect(
    parseCreateWallet(
      create({ initialBalance: { amount: "0.00", currency: "BRL" } }),
    ).initialBalance.isZero(),
  ).toBe(true);
});

test("a balance that is not the contract is INVALID_MONEY; anything else wrong with the body is INVALID_PAYLOAD", () => {
  for (const amount of ["-1.00", "1", "NaN", "1000000000000000000.00", 5])
    expect(
      code(() =>
        parseCreateWallet(
          create({ initialBalance: { amount, currency: "BRL" } }),
        ),
      ),
    ).toBe("INVALID_MONEY");
  expect(
    code(() => parseCreateWallet(create({ initialBalance: undefined }))),
  ).toBe("INVALID_MONEY");
  expect(
    code(() => parseCreateWallet(create({ playerId: PLAYER.toUpperCase() }))),
  ).toBe("INVALID_PAYLOAD");
  expect(
    code(() => parseCreateWallet(create({ playerId: `${PLAYER}\u0000` }))),
  ).toBe("INVALID_PAYLOAD");
  expect(code(() => parseCreateWallet(create({ surprise: true })))).toBe(
    "INVALID_PAYLOAD",
  );
  expect(code(() => parseCreateWallet(null))).toBe("INVALID_PAYLOAD");
});

test("an id in a path is a lowercase UUID", () => {
  expect(parseUuidParam(PLAYER)).toBe(PLAYER);
  for (const bad of [
    PLAYER.toUpperCase(),
    "nope",
    "",
    `${PLAYER}\u0000`,
    `${PLAYER}x`,
    ` ${PLAYER}`,
  ])
    expect(code(() => parseUuidParam(bad))).toBe("INVALID_PAYLOAD");
});
