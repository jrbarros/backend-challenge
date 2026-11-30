import { expect, test } from "bun:test";
import { DomainError } from "../../../shared/domain/errors";
import { Money } from "../../../shared/domain/money";
import { type LedgerLine, WalletLedgerEntry } from "./ledger-entry";
import { Wallet } from "./wallet";

const money = (amount: string, currency = "BRL") =>
  Money.from({ amount, currency });
const t0 = new Date("2026-11-29T10:00:00.000Z");
const t1 = new Date("2026-11-29T10:00:01.000Z");
const open = (balance: string) =>
  Wallet.open({
    id: "w-1",
    playerId: "p-1",
    initialBalance: money(balance),
    now: t0,
  });
const snapshot = (w: Wallet) => [
  w.balance.toJSON().amount,
  w.version,
  w.updatedAt.getTime(),
];
const json = (line: LedgerLine) => ({
  direction: line.direction,
  amount: line.amount.toJSON().amount,
  before: line.balanceBefore.toJSON().amount,
  after: line.balanceAfter.toJSON().amount,
  version: line.walletVersion,
});

// U-W1
test("open: the wallet starts at version 1 with the initial balance, and the opening line is a CREDIT at version 1 from zero when the balance is above zero", () => {
  const w = open("1000.00");
  expect([
    w.id,
    w.playerId,
    w.currency,
    w.balance.toJSON().amount,
    w.version,
    w.createdAt,
    w.updatedAt,
  ]).toEqual(["w-1", "p-1", "BRL", "1000.00", 1, t0, t0]);
  expect(json(w.openingLine()!)).toEqual({
    direction: "CREDIT",
    amount: "1000.00",
    before: "0.00",
    after: "1000.00",
    version: 1,
  });
});

test("open at zero: version 1, no opening line, and the first movement lands on version 2", () => {
  const w = open("0.00");
  expect([w.version, w.openingLine()]).toEqual([1, undefined]);
  const moved = w.credit(money("5.00"), t1);
  expect(moved.ok && moved.line.walletVersion).toBe(2);
});

test("a wallet that has moved has no opening line any more", () => {
  const w = open("10.00");
  w.debit(money("1.00"), t1);
  expect(w.openingLine()).toBeUndefined();
});

// U-W2
test("debit and credit return the line with the balance before and after, and raise the version by one each", () => {
  const w = open("100.00");
  const debit = w.debit(money("30.00"), t1);
  expect(debit.ok && json(debit.line)).toEqual({
    direction: "DEBIT",
    amount: "30.00",
    before: "100.00",
    after: "70.00",
    version: 2,
  });
  const credit = w.credit(money("5.00"), t1);
  expect(credit.ok && json(credit.line)).toEqual({
    direction: "CREDIT",
    amount: "5.00",
    before: "70.00",
    after: "75.00",
    version: 3,
  });
  expect([w.balance.toJSON().amount, w.version, w.updatedAt]).toEqual([
    "75.00",
    3,
    t1,
  ]);
});

// U-W3
test("a debit above the balance is INSUFFICIENT_FUNDS and changes nothing; a debit of exactly the balance is accepted", () => {
  const w = open("100.00");
  const before = snapshot(w);
  expect(w.debit(money("100.01"), t1)).toEqual({
    ok: false,
    code: "INSUFFICIENT_FUNDS",
  });
  expect(snapshot(w)).toEqual(before);
  const all = w.debit(money("100.00"), t1);
  expect(all.ok && json(all.line).after).toBe("0.00");
});

// U-W4: a seeded random sequence: the balance is never negative and ends where the accepted lines say
test("over 500 random credits and debits the balance never goes negative and equals the sum of the accepted lines", () => {
  let seed = 20261129;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const w = open("50.00");
  let sum = 5000n;
  let accepted = 0;
  for (let i = 0; i < 500; i++) {
    const amount = Money.fromCents(
      BigInt(1 + Math.floor(next() * 3000)),
      "BRL",
    );
    const result = next() < 0.5 ? w.debit(amount, t1) : w.credit(amount, t1);
    if (result.ok) {
      accepted++;
      sum += result.line.direction === "CREDIT" ? amount.cents : -amount.cents;
    }
    expect(w.balance.isNegative()).toBe(false);
  }
  expect(w.balance.cents).toBe(sum);
  expect(w.version).toBe(1 + accepted);
});

// U-W5: a LOSS never reaches the wallet: it has no method for it (the rule is in settleWager, task 4)
test("the wallet has no way to record a LOSS", () => {
  expect(
    Object.getOwnPropertyNames(Wallet.prototype).filter((n) => /loss/i.test(n)),
  ).toEqual([]);
});

// U-W6
test("another currency is CURRENCY_MISMATCH for debit and credit, and changes nothing", () => {
  const w = open("100.00");
  const before = snapshot(w);
  const usd = money("1.00", "USD");
  expect(w.debit(usd, t1)).toEqual({ ok: false, code: "CURRENCY_MISMATCH" });
  expect(w.credit(usd, t1)).toEqual({ ok: false, code: "CURRENCY_MISMATCH" });
  expect(snapshot(w)).toEqual(before);
});

// U-W7
test("rehydrate rebuilds any stored state without revalidating it", () => {
  const state = {
    id: "w-2",
    playerId: "p-2",
    currency: "BRL",
    balance: Money.zero("BRL"),
    version: 7,
    createdAt: t0,
    updatedAt: t1,
  };
  const w = Wallet.rehydrate(state);
  expect([
    w.id,
    w.playerId,
    w.currency,
    w.balance.isZero(),
    w.version,
    w.createdAt,
    w.updatedAt,
  ]).toEqual(["w-2", "p-2", "BRL", true, 7, t0, t1]);
  expect(() => Wallet.rehydrate({ ...state, version: 0 })).not.toThrow(); // what is stored is what happened: the schema, not this object, guards the history
});

// the first review focus of plan 3: the ceiling
test("a credit that lands exactly on the capacity of the column is accepted, one cent more is BALANCE_LIMIT_EXCEEDED and changes nothing", () => {
  const w = Wallet.rehydrate({
    id: "w",
    playerId: "p",
    currency: "BRL",
    balance: Money.fromStored("999999999999999999.98", "BRL"),
    version: 5,
    createdAt: t0,
    updatedAt: t0,
  });
  const atTheCeiling = w.credit(money("0.01"), t1);
  expect(atTheCeiling.ok && json(atTheCeiling.line).after).toBe(
    "999999999999999999.99",
  );
  const before = snapshot(w);
  expect(w.credit(money("0.01"), t1)).toEqual({
    ok: false,
    code: "BALANCE_LIMIT_EXCEEDED",
  });
  expect(snapshot(w)).toEqual(before);
});

test("an amount that is not above zero is a programming error, not a business outcome", () => {
  const w = open("10.00");
  expect(() => w.debit(Money.zero("BRL"), t1)).toThrow(DomainError);
  expect(() => w.credit(money("1.00").negate(), t1)).toThrow(DomainError);
});

// the ledger entry
const line = (o: Partial<LedgerLine> = {}): LedgerLine => ({
  direction: "DEBIT",
  amount: money("10.00"),
  balanceBefore: money("100.00"),
  balanceAfter: money("90.00"),
  walletVersion: 2,
  ...o,
});

test("a ledger entry is created from a balanced line and says so", () => {
  const entry = WalletLedgerEntry.create({
    id: "e-1",
    walletId: "w-1",
    transactionId: "t-1",
    line: line(),
    createdAt: t0,
  });
  expect([
    entry.id,
    entry.walletId,
    entry.transactionId,
    entry.direction,
    entry.money.toJSON().amount,
    entry.balanceBefore.toJSON().amount,
    entry.balanceAfter.toJSON().amount,
    entry.walletVersion,
    entry.createdAt,
  ]).toEqual(["e-1", "w-1", "t-1", "DEBIT", "10.00", "100.00", "90.00", 2, t0]);
  expect(entry.isBalanced()).toBe(true);
  expect(
    WalletLedgerEntry.create({
      id: "e-2",
      walletId: "w",
      transactionId: "t",
      line: line({ direction: "CREDIT", balanceAfter: money("110.00") }),
      createdAt: t0,
    }).isBalanced(),
  ).toBe(true);
});

test("a ledger entry whose arithmetic does not hold cannot be created", () => {
  for (const bad of [
    line({ balanceAfter: money("91.00") }),
    line({ direction: "CREDIT" }),
    line({ direction: "DEBIT", balanceAfter: money("110.00") }),
  ]) {
    expect(() =>
      WalletLedgerEntry.create({
        id: "e",
        walletId: "w",
        transactionId: "t",
        line: bad,
        createdAt: t0,
      }),
    ).toThrow(DomainError);
  }
});

test("a ledger entry cannot be changed: no field can be assigned and there are no methods of transition", () => {
  const entry = WalletLedgerEntry.create({
    id: "e-1",
    walletId: "w-1",
    transactionId: "t-1",
    line: line(),
    createdAt: t0,
  });
  expect(() => {
    // @ts-expect-error the fields are readonly
    entry.walletVersion = 9;
  }).toThrow();
  expect(
    Object.getOwnPropertyNames(WalletLedgerEntry.prototype).sort(),
  ).toEqual(["constructor", "isBalanced"]);
  const again = WalletLedgerEntry.rehydrate({
    id: "e-1",
    walletId: "w-1",
    transactionId: "t-1",
    direction: "DEBIT",
    money: money("10.00"),
    balanceBefore: money("100.00"),
    balanceAfter: money("95.00"),
    walletVersion: 2,
    createdAt: t0,
  });
  expect(again.isBalanced()).toBe(false); // rehydrate does not revalidate: the stored fact is shown as it is
});
