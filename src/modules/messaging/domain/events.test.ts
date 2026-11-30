import { expect, test } from "bun:test";
import { DomainError } from "../../../shared/domain/errors";
import { Money } from "../../../shared/domain/money";
import type { LedgerLine } from "../../wallet/domain/ledger-entry";
import { WagerTransaction } from "../../wagering/domain/wager-transaction";
import {
  type EventContext,
  IntegrationEvent,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "./events";
import { InboxMessage } from "./inbox-message";
import { OutboxMessage } from "./outbox-message";

const money = (amount: string) => Money.from({ amount, currency: "BRL" });
const t0 = new Date("2026-11-29T10:00:00.000Z");
const t1 = new Date("2026-11-29T10:00:05.000Z");
const ctx = (o: Partial<EventContext> = {}): EventContext => ({
  eventId: "ev-1",
  correlationId: "corr-1",
  causationId: "tx-1",
  occurredAt: t1,
  ...o,
});
const bet = () =>
  WagerTransaction.create({
    id: "tx-1",
    providerId: "provider-a",
    externalTransactionId: "ext-1",
    idempotencyKey: "k-1",
    payloadHash: `v1:${"a".repeat(64)}`,
    walletId: "w-1",
    playerId: "p-1",
    roundId: "r-1",
    gameId: "g-1",
    kind: "BET",
    money: money("25.00"),
    createdAt: t0,
  });
const line: LedgerLine = {
  direction: "DEBIT",
  amount: money("25.00"),
  balanceBefore: money("1000.00"),
  balanceAfter: money("975.00"),
  walletVersion: 2,
};
const base = {
  transactionId: "tx-1",
  providerId: "provider-a",
  externalTransactionId: "ext-1",
  walletId: "w-1",
  playerId: "p-1",
  roundId: "r-1",
  gameId: "g-1",
  kind: "BET" as const,
  money: { amount: "25.00", currency: "BRL" },
};

test("WagerTransactionProcessed: the envelope of the README and the data of the transaction, with money as strings", () => {
  const tx = bet();
  tx.markProcessed(undefined, t1);
  const event = WagerTransactionProcessed.from(
    tx,
    { balance: money("975.00"), walletVersion: 2 },
    ctx(),
  );
  expect(event.toJSON()).toEqual({
    eventId: "ev-1",
    eventType: "WagerTransactionProcessed",
    aggregateId: "w-1",
    correlationId: "corr-1",
    causationId: "tx-1",
    occurredAt: "2026-11-29T10:00:05.000Z",
    version: 1,
    data: {
      ...base,
      status: "PROCESSED",
      balance: { amount: "975.00", currency: "BRL" },
      walletVersion: 2,
    },
  });
});

test("WagerTransactionRejected carries the code and the balance the request saw, and only a REJECTED transaction makes one", () => {
  const tx = bet();
  tx.reject("INSUFFICIENT_FUNDS", t1);
  const event = WagerTransactionRejected.from(
    tx,
    { balance: money("10.00") },
    ctx(),
  );
  expect(event.toJSON().data).toEqual({
    ...base,
    status: "REJECTED",
    failureCode: "INSUFFICIENT_FUNDS",
    balance: { amount: "10.00", currency: "BRL" },
  });
  expect(event.toJSON().eventType).toBe("WagerTransactionRejected");
  expect(() =>
    WagerTransactionRejected.from(bet(), { balance: money("10.00") }, ctx()),
  ).toThrow(DomainError);
});

test("WagerTransactionPendingReference carries what the transaction waits for and until when", () => {
  const tx = WagerTransaction.create({
    id: "tx-2",
    providerId: "provider-a",
    externalTransactionId: "ext-2",
    idempotencyKey: "k-2",
    payloadHash: `v1:${"a".repeat(64)}`,
    walletId: "w-1",
    playerId: "p-1",
    roundId: "r-1",
    gameId: "g-1",
    kind: "REFUND",
    money: money("25.00"),
    referenceExternalTransactionId: "ext-1",
    createdAt: t0,
  });
  tx.markPendingReference();
  const event = WagerTransactionPendingReference.from(
    tx,
    { expiresAt: new Date("2026-11-29T11:00:00.000Z") },
    ctx({ causationId: undefined }),
  );
  const json = event.toJSON();
  expect(json.eventType).toBe("WagerTransactionPendingReference");
  expect(json.data).toMatchObject({
    transactionId: "tx-2",
    kind: "REFUND",
    status: "PENDING_REFERENCE",
    referenceExternalTransactionId: "ext-1",
    expiresAt: "2026-11-29T11:00:00.000Z",
  });
  expect("causationId" in json).toBe(false); // optional: left out, not null
});

test("WalletBalanceChanged is the line of the ledger as the README describes it", () => {
  const event = WalletBalanceChanged.from(
    { walletId: "w-1", transactionId: "tx-1", line },
    ctx(),
  );
  expect(event.toJSON().data).toEqual({
    walletId: "w-1",
    transactionId: "tx-1",
    direction: "DEBIT",
    money: { amount: "25.00", currency: "BRL" },
    balanceBefore: { amount: "1000.00", currency: "BRL" },
    balanceAfter: { amount: "975.00", currency: "BRL" },
    walletVersion: 2,
  });
});

test("type, version and aggregate come from the class and the wallet, and the payload is plain JSON that survives a round trip", () => {
  const tx = bet();
  tx.markProcessed(undefined, t1);
  const events: IntegrationEvent<unknown>[] = [
    WagerTransactionProcessed.from(
      tx,
      { balance: money("975.00"), walletVersion: 2 },
      ctx(),
    ),
    WalletBalanceChanged.from(
      { walletId: "w-1", transactionId: "tx-1", line },
      ctx({ eventId: "ev-2" }),
    ),
  ];
  expect(events.map((e) => [e.eventType, e.version, e.aggregateId])).toEqual([
    ["WagerTransactionProcessed", 1, "w-1"],
    ["WalletBalanceChanged", 1, "w-1"],
  ]);
  for (const event of events) {
    expect(JSON.parse(JSON.stringify(event))).toEqual(event.toJSON()); // no Money instance, no Date, no bigint left in it
    expect(JSON.stringify(event)).not.toMatch(
      /cents|\d{4}-\d{2}-\d{2}T[^"]*Z"\s*:/,
    );
  }
});

test("a LOSS that was processed carries the balance and version it left unchanged", () => {
  const tx = WagerTransaction.create({
    id: "tx-3",
    providerId: "provider-a",
    externalTransactionId: "ext-3",
    idempotencyKey: "k-3",
    payloadHash: `v1:${"a".repeat(64)}`,
    walletId: "w-1",
    playerId: "p-1",
    roundId: "r-1",
    gameId: "g-1",
    kind: "LOSS",
    money: money("0.00"),
    createdAt: t0,
  });
  tx.markProcessed(undefined, t1);
  const data = WagerTransactionProcessed.from(
    tx,
    { balance: money("975.00"), walletVersion: 2 },
    ctx(),
  ).toJSON().data as { kind: string; balance: unknown; walletVersion: number };
  expect([data.kind, data.balance, data.walletVersion]).toEqual([
    "LOSS",
    { amount: "975.00", currency: "BRL" },
    2,
  ]);
});

test("OutboxMessage.enqueue takes the event id as its id, the wallet as its aggregate, and the envelope as its payload", () => {
  const event = WalletBalanceChanged.from(
    { walletId: "w-1", transactionId: "tx-1", line },
    ctx(),
  );
  const message = OutboxMessage.enqueue(event);
  expect([
    message.id,
    message.aggregateId,
    message.eventType,
    message.payload,
    message.attempts,
    message.isPending(),
  ]).toEqual(["ev-1", "w-1", "WalletBalanceChanged", event.toJSON(), 0, true]);
  const published = OutboxMessage.rehydrate({
    ...message,
    attempts: 2,
    publishedAt: t1,
  });
  expect([published.isPending(), published.attempts]).toEqual([false, 2]);
  expect(
    OutboxMessage.rehydrate({ ...message, failedAt: t1 }).isPending(),
  ).toBe(false);
});

test("InboxMessage.receive keeps the consumer, the message and the hash, and is processed when it is written", () => {
  const message = InboxMessage.receive({
    consumerName: "wager-commands",
    messageId: "msg-1",
    payloadHash: `v1:${"c".repeat(64)}`,
    now: t0,
  });
  expect([
    message.consumerName,
    message.messageId,
    message.payloadHash,
    message.processedAt,
  ]).toEqual(["wager-commands", "msg-1", `v1:${"c".repeat(64)}`, t0]);
  expect(
    InboxMessage.rehydrate({
      consumerName: "c",
      messageId: "m",
      payloadHash: "h",
      processedAt: t1,
    }).processedAt,
  ).toBe(t1);
});
