import { expect, test } from "bun:test";
import {
  groupBy,
  money,
  range,
  uuid,
  wagerBody,
  wagerMessage,
} from "./builders";

const wallet = { id: "wallet-1", playerId: "player-1" };

test("uuid() is a version 7 UUID and never repeats", () => {
  const ids = range(50).map(() => uuid());
  expect(new Set(ids).size).toBe(50);
  for (const id of ids)
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
});

test("money() is a decimal string with a currency, BRL by default", () => {
  expect(money("25.00")).toEqual({ amount: "25.00", currency: "BRL" });
  expect(money("1.50", "USD")).toEqual({ amount: "1.50", currency: "USD" });
});

test("wagerBody() fills the defaults of the spec example and takes the rest from the wallet", () => {
  const body = wagerBody({
    wallet,
    kind: "BET",
    amount: "25.00",
    externalId: "transaction-123",
  });
  expect(body).toEqual({
    providerId: "provider-a",
    externalTransactionId: "transaction-123",
    playerId: "player-1",
    walletId: "wallet-1",
    roundId: "round-987",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "25.00", currency: "BRL" },
  });
  expect("referenceExternalTransactionId" in body).toBe(false); // absent, not undefined
});

test("wagerBody() takes provider, round and reference when given, and a fresh external id otherwise", () => {
  const refund = wagerBody({
    wallet,
    kind: "REFUND",
    amount: "5.00",
    providerId: "provider-b",
    roundId: "round-1",
    reference: "bet-1",
  });
  expect(refund).toMatchObject({
    providerId: "provider-b",
    roundId: "round-1",
    kind: "REFUND",
    referenceExternalTransactionId: "bet-1",
  });
  const other = wagerBody({ wallet, kind: "BET", amount: "1.00" });
  expect(refund.externalTransactionId).not.toBe(other.externalTransactionId);
  expect(other.externalTransactionId.length).toBeGreaterThan(10);
});

test("wagerMessage() wraps a body in the SQS envelope of the spec, with the default idempotency key", () => {
  const body = wagerBody({
    wallet,
    kind: "BET",
    amount: "25.00",
    externalId: "transaction-123",
  });
  const message = wagerMessage(body);
  expect(message).toMatchObject({
    type: "WagerTransactionRequested",
    data: { ...body, idempotencyKey: "provider-a:transaction-123" },
  });
  expect(message.messageId).toMatch(/^msg-/);
  expect(new Date(message.occurredAt).toISOString()).toBe(message.occurredAt);
  expect(wagerMessage(body, { messageId: "m-1", key: "k-1" })).toMatchObject({
    messageId: "m-1",
    data: { idempotencyKey: "k-1" },
  });
  expect(wagerMessage(body).messageId).not.toBe(message.messageId);
});

test("range() counts from zero", () => {
  expect(range(4)).toEqual([0, 1, 2, 3]);
  expect(range(0)).toEqual([]);
});

test("groupBy() keeps the order of the items and of the first appearance of each key", () => {
  const grouped = groupBy(["b1", "a1", "b2", "a2", "c1"], (x) => x[0]!);
  expect([...grouped.keys()]).toEqual(["b", "a", "c"]);
  expect(grouped.get("b")).toEqual(["b1", "b2"]);
  expect(grouped.get("a")).toEqual(["a1", "a2"]);
});
