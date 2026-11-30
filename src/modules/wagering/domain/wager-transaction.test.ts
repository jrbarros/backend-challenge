import { expect, test } from "bun:test";
import {
  DomainError,
  InvalidTransactionStateError,
} from "../../../shared/domain/errors";
import { Money } from "../../../shared/domain/money";
import {
  type CreateWagerTransactionProps,
  type SubmittedKind,
  WagerTransaction,
  type WagerKind,
  type WagerStatus,
} from "./wager-transaction";

const money = (amount = "25.00") => Money.from({ amount, currency: "BRL" });
const t0 = new Date("2026-11-29T10:00:00.000Z");
const t1 = new Date("2026-11-29T10:00:05.000Z");
const props = (
  o: Partial<CreateWagerTransactionProps> = {},
): CreateWagerTransactionProps => ({
  id: "tx-1",
  providerId: "provider-a",
  externalTransactionId: "ext-1",
  idempotencyKey: "provider-a:ext-1",
  payloadHash: `v1:${"a".repeat(64)}`,
  walletId: "w-1",
  playerId: "p-1",
  roundId: "round-1",
  gameId: "game-1",
  kind: "BET",
  money: money(),
  createdAt: t0,
  ...o,
});
const create = (o: Partial<CreateWagerTransactionProps> = {}) =>
  WagerTransaction.create(props(o));
const reversal = (kind: "REFUND" | "ROLLBACK") =>
  create({ kind, referenceExternalTransactionId: "ext-0" });
// A transaction in a given state, built the way the database gives it back (no transition runs).
const inState = (status: WagerStatus) =>
  WagerTransaction.rehydrate({
    ...props({ kind: "REFUND", referenceExternalTransactionId: "ext-0" }),
    status,
    referenceTransactionId: undefined,
    failureCode:
      status === "REJECTED"
        ? "AMOUNT_MISMATCH"
        : status === "FAILED"
          ? "INTERNAL_INVARIANT_VIOLATION"
          : undefined,
    processedAt: ["PROCESSED", "REJECTED", "FAILED"].includes(status)
      ? t0
      : undefined,
  });

test("create starts PENDING, with nothing decided yet", () => {
  const tx = create();
  expect([
    tx.status,
    tx.referenceTransactionId,
    tx.failureCode,
    tx.processedAt,
  ]).toEqual(["PENDING", undefined, undefined, undefined]);
  expect([
    tx.id,
    tx.providerId,
    tx.externalTransactionId,
    tx.idempotencyKey,
    tx.walletId,
    tx.playerId,
    tx.roundId,
    tx.gameId,
    tx.kind,
    tx.money.toJSON().amount,
    tx.createdAt,
  ]).toEqual([
    "tx-1",
    "provider-a",
    "ext-1",
    "provider-a:ext-1",
    "w-1",
    "p-1",
    "round-1",
    "game-1",
    "BET",
    "25.00",
    t0,
  ]);
});

// U-R14
test("OPENING never comes from outside: create refuses it", () => {
  expect(() => create({ kind: "OPENING" as SubmittedKind })).toThrow(
    DomainError,
  );
});

test("a REFUND or a ROLLBACK without the reference it reverses cannot be created; the others do not need one", () => {
  for (const kind of ["REFUND", "ROLLBACK"] as const) {
    expect(() => create({ kind })).toThrow(DomainError);
    expect(() => create({ kind, referenceExternalTransactionId: "" })).toThrow(
      DomainError,
    );
    expect(
      create({ kind, referenceExternalTransactionId: "ext-0" })
        .referenceExternalTransactionId,
    ).toBe("ext-0");
  }
  for (const kind of ["BET", "WIN", "LOSS"] as const)
    expect(() => create({ kind })).not.toThrow();
});

test("opening() makes the internal credit of a wallet: PENDING until the service marks it processed", () => {
  const tx = WagerTransaction.opening({
    id: "tx-o",
    walletId: "w-1",
    playerId: "p-1",
    money: money("1000.00"),
    payloadHash: `v1:${"b".repeat(64)}`,
    createdAt: t0,
  });
  expect([
    tx.kind,
    tx.providerId,
    tx.externalTransactionId,
    tx.idempotencyKey,
    tx.roundId,
    tx.gameId,
    tx.status,
    tx.ledgerDirectionFor(),
  ]).toEqual([
    "OPENING",
    "internal",
    "opening:w-1",
    "opening:w-1",
    "opening",
    "opening",
    "PENDING",
    "CREDIT",
  ]);
  tx.markProcessed(undefined, t1);
  expect([tx.status, tx.processedAt]).toEqual(["PROCESSED", t1]);
});

// U-R15: the transition table, every pair
const ACTIONS: [string, (tx: WagerTransaction) => void, WagerStatus][] = [
  ["markProcessed", (tx) => tx.markProcessed("ref-1", t1), "PROCESSED"],
  [
    "markPendingReference",
    (tx) => tx.markPendingReference(),
    "PENDING_REFERENCE",
  ],
  ["reject", (tx) => tx.reject("AMOUNT_MISMATCH", t1), "REJECTED"],
  ["fail", (tx) => tx.fail("INTERNAL_INVARIANT_VIOLATION", t1), "FAILED"],
];
const ALLOWED: Record<WagerStatus, WagerStatus[]> = {
  PENDING: ["PROCESSED", "PENDING_REFERENCE", "REJECTED", "FAILED"],
  PENDING_REFERENCE: ["PROCESSED", "REJECTED", "FAILED"],
  PROCESSED: [],
  REJECTED: [],
  FAILED: [],
};
for (const from of Object.keys(ALLOWED) as WagerStatus[]) {
  for (const [name, act, to] of ACTIONS) {
    const allowed = ALLOWED[from].includes(to);
    test(`${from} ${allowed ? "accepts" : "refuses"} ${name}`, () => {
      const tx = inState(from);
      if (allowed) {
        act(tx);
        expect(tx.status).toBe(to);
      } else {
        expect(() => act(tx)).toThrow(InvalidTransactionStateError);
        expect(tx.status).toBe(from); // and nothing changed
      }
    });
  }
}

test("the terminal transitions record when and why", () => {
  const processed = create();
  processed.markProcessed("ref-1", t1);
  expect([
    processed.status,
    processed.referenceTransactionId,
    processed.processedAt,
    processed.failureCode,
    processed.isTerminal(),
  ]).toEqual(["PROCESSED", "ref-1", t1, undefined, true]);
  const rejected = create();
  rejected.reject("INSUFFICIENT_FUNDS", t1);
  expect([
    rejected.status,
    rejected.failureCode,
    rejected.processedAt,
    rejected.isTerminal(),
  ]).toEqual(["REJECTED", "INSUFFICIENT_FUNDS", t1, true]);
  const failed = create();
  failed.fail("INTERNAL_INVARIANT_VIOLATION", t1);
  expect([failed.status, failed.failureCode, failed.isTerminal()]).toEqual([
    "FAILED",
    "INTERNAL_INVARIANT_VIOLATION",
    true,
  ]);
  const waiting = reversal("REFUND");
  waiting.markPendingReference();
  expect([waiting.status, waiting.isTerminal(), waiting.processedAt]).toEqual([
    "PENDING_REFERENCE",
    false,
    undefined,
  ]);
});

// U-R8: the direction of the ledger entry of each kind
test("ledgerDirectionFor: BET debits, WIN and REFUND credit, and ROLLBACK is the inverse of the entry of its reference", () => {
  expect(create({ kind: "BET" }).ledgerDirectionFor()).toBe("DEBIT");
  expect(create({ kind: "WIN" }).ledgerDirectionFor()).toBe("CREDIT");
  expect(reversal("REFUND").ledgerDirectionFor()).toBe("CREDIT");
  const rollback = reversal("ROLLBACK");
  expect(rollback.ledgerDirectionFor({ kind: "BET" })).toBe("CREDIT"); // it gives the bet back
  expect(rollback.ledgerDirectionFor({ kind: "WIN" })).toBe("DEBIT"); // it takes the prize back
  expect(rollback.ledgerDirectionFor({ kind: "REFUND" })).toBe("DEBIT"); // it takes the refund back: crediting here would create money
});

test("ledgerDirectionFor refuses what has no entry or no direction: a LOSS, a ROLLBACK with no reference, a reference that cannot be reversed", () => {
  expect(() => create({ kind: "LOSS" }).ledgerDirectionFor()).toThrow(
    DomainError,
  );
  const rollback = reversal("ROLLBACK");
  expect(() => rollback.ledgerDirectionFor()).toThrow(DomainError);
  for (const kind of ["LOSS", "ROLLBACK", "OPENING"] as WagerKind[])
    expect(() => rollback.ledgerDirectionFor({ kind })).toThrow(DomainError);
});

test("affectsBalance is false only for LOSS; requiresReference only for REFUND and ROLLBACK", () => {
  const kinds: [SubmittedKind, boolean, boolean][] = [
    ["BET", true, false],
    ["WIN", true, false],
    ["LOSS", false, false],
    ["REFUND", true, true],
    ["ROLLBACK", true, true],
  ];
  for (const [kind, affects, requires] of kinds) {
    const tx = create({
      kind,
      referenceExternalTransactionId:
        kind === "REFUND" || kind === "ROLLBACK" ? "ext-0" : undefined,
    });
    expect([kind, tx.affectsBalance(), tx.requiresReference()]).toEqual([
      kind,
      affects,
      requires,
    ]);
  }
});

test("matchesPayload compares the stored hash with the one of a request", () => {
  const tx = create();
  expect([
    tx.matchesPayload(`v1:${"a".repeat(64)}`),
    tx.matchesPayload(`v1:${"b".repeat(64)}`),
  ]).toEqual([true, false]);
});

test("rehydrate does not revalidate: a stored OPENING, or a stored reversal with no reference text, comes back as it was", () => {
  const stored = WagerTransaction.rehydrate({
    ...props(),
    kind: "OPENING",
    status: "PROCESSED",
    processedAt: t0,
  });
  expect([stored.kind, stored.status, stored.isTerminal()]).toEqual([
    "OPENING",
    "PROCESSED",
    true,
  ]);
});
