import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CurrencyMismatchError, InvalidMoneyError } from "./errors";
import { MAX_BALANCE_CENTS, Money } from "./money";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

// U-M1
test("Money.from accepts the amounts of the contract, up to 16 integer digits", () => {
  for (const amount of ["25.00", "0.00", "0.01", "9999999999999999.99"])
    expect(brl(amount).toJSON()).toEqual({ amount, currency: "BRL" });
});

// U-M2: every one of these is refused as it is, none is normalised (normalising would give one value two spellings and two hashes)
test.each([
  "NaN",
  "Infinity",
  "-Infinity",
  "1e3",
  "1E3",
  "",
  " ",
  "-1.00",
  "+1.00",
  "1.001",
  "1.0",
  "1",
  ".50",
  "01.00",
  "25.00 ",
  " 25.00",
  "1,00",
  "٢٥.٠٠",
  "10000000000000000.00",
  "1.00\u0000",
])("Money.from refuses the amount %p", (amount) => {
  expect(() => brl(amount)).toThrow(InvalidMoneyError);
  expect(() => brl(amount)).toThrow(
    expect.objectContaining({ reason: "FORMAT" }),
  );
});

test("Money.from refuses what is not a string, and a currency that is not three capital letters", () => {
  for (const amount of [25, 25.5, null, undefined, {}, [], true]) {
    expect(() =>
      Money.from({ amount: amount as never, currency: "BRL" }),
    ).toThrow(
      expect.objectContaining({
        name: "InvalidMoneyError",
        reason: "NOT_A_STRING",
      }),
    );
  }
  for (const currency of ["brl", "BRLL", "BR", "", "B1L", "BRL "]) {
    expect(() => Money.from({ amount: "1.00", currency })).toThrow(
      expect.objectContaining({
        name: "InvalidMoneyError",
        reason: "CURRENCY",
      }),
    );
  }
});

// U-M3
test("add, subtract and negate are exact: 0.10 + 0.20 is 0.30", () => {
  expect(brl("0.10").add(brl("0.20")).toJSON().amount).toBe("0.30");
  expect(brl("100.00").subtract(brl("0.01")).toJSON().amount).toBe("99.99");
  expect(brl("25.00").negate().toJSON().amount).toBe("-25.00");
  expect(brl("0.00").negate().toJSON().amount).toBe("0.00"); // no negative zero
  expect(brl("1.00").subtract(brl("3.50")).toJSON().amount).toBe("-2.50"); // the result of an operation may go below zero
  expect(brl("0.05").subtract(brl("0.06")).toJSON().amount).toBe("-0.01");
});

// U-M4 and the first Review Focus: nothing is lost above 2^53 cents
test("sums above 2^53 cents keep every cent, and 0.01 on a balance of 18 integer digits is exact", () => {
  expect(brl("9007199254740993.00").add(brl("0.01")).toJSON().amount).toBe(
    "9007199254740993.01",
  );
  const big = Money.fromStored("999999999999999998.99", "BRL");
  expect(big.add(brl("0.01")).toJSON().amount).toBe("999999999999999999.00");
  expect(big.add(brl("0.01")).subtract(brl("0.01")).equals(big)).toBe(true);
});

// U-M5
test("every operation returns a new instance and leaves its operands as they were", () => {
  const a = brl("10.00");
  const b = brl("4.00");
  const sum = a.add(b);
  expect([a.toJSON().amount, b.toJSON().amount, sum.toJSON().amount]).toEqual([
    "10.00",
    "4.00",
    "14.00",
  ]);
  expect(sum).not.toBe(a);
  expect(a.subtract(b)).not.toBe(a);
  expect(a.negate()).not.toBe(a);
  expect(() => {
    (a as unknown as { cents: bigint }).cents = 1n;
  }).toThrow(); // frozen, not just typed readonly
});

// U-M6
test("every binary operation on two currencies is a domain error", () => {
  const usd = Money.from({ amount: "1.00", currency: "USD" });
  const ops: [string, () => unknown][] = [
    ["add", () => brl("1.00").add(usd)],
    ["subtract", () => brl("1.00").subtract(usd)],
    ["isLessThan", () => brl("1.00").isLessThan(usd)],
    ["equals", () => brl("1.00").equals(usd)],
  ];
  for (const [name, op] of ops) expect(op, name).toThrow(CurrencyMismatchError);
});

// U-M7
test("toJSON has two decimals and the currency, also for zero and for a negative result; toString says both", () => {
  expect(brl("0.00").toJSON()).toEqual({ amount: "0.00", currency: "BRL" });
  expect(brl("1.00").subtract(brl("1.01")).toJSON()).toEqual({
    amount: "-0.01",
    currency: "BRL",
  });
  expect(JSON.parse(JSON.stringify(brl("25.00")))).toEqual({
    amount: "25.00",
    currency: "BRL",
  });
  expect(brl("25.00").toString()).toBe("25.00 BRL");
});

// U-M8
test("isZero, isPositive, isNegative, isLessThan and equals", () => {
  const zero = Money.zero("BRL");
  const negative = brl("1.00").subtract(brl("2.00"));
  expect([zero.isZero(), zero.isPositive(), zero.isNegative()]).toEqual([
    true,
    false,
    false,
  ]);
  expect([
    brl("0.01").isZero(),
    brl("0.01").isPositive(),
    brl("0.01").isNegative(),
  ]).toEqual([false, true, false]);
  expect([
    negative.isZero(),
    negative.isPositive(),
    negative.isNegative(),
  ]).toEqual([false, false, true]);
  expect([
    brl("1.00").isLessThan(brl("1.01")),
    brl("1.01").isLessThan(brl("1.00")),
    brl("1.00").isLessThan(brl("1.00")),
  ]).toEqual([true, false, false]);
  expect([
    brl("1.00").equals(brl("1.00")),
    brl("1.00").equals(brl("1.01")),
  ]).toEqual([true, false]);
});

// U-M9
test("no path of Money goes through number: the file has no parseFloat, Number(, parseInt, Math. or toFixed, and no number in a signature", () => {
  const source = readFileSync(`${import.meta.dir}/money.ts`, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  expect(
    source.match(
      /parseFloat|Number\(|parseInt|Math\.|toFixed|:\s*number\b|<number>|\bas number\b/g,
    ) ?? [],
  ).toEqual([]);
});

// U-M10
test("exceedsCapacity is the capacity of numeric(20,2): false at the largest balance, true one cent above", () => {
  const largest = Money.fromCents(MAX_BALANCE_CENTS, "BRL");
  expect(largest.toJSON().amount).toBe("999999999999999999.99");
  expect(largest.exceedsCapacity()).toBe(false);
  expect(largest.add(brl("0.01")).exceedsCapacity()).toBe(true);
  expect(Money.zero("BRL").exceedsCapacity()).toBe(false);
});

test("fromStored reads a numeric(20,2) column and refuses anything else", () => {
  for (const stored of ["0.00", "25.00", "999999999999999999.99"])
    expect(Money.fromStored(stored, "BRL").toJSON().amount).toBe(stored);
  for (const stored of [
    "1.5",
    "1",
    "-1.00",
    "1e3",
    "",
    "1000000000000000000.00",
    "NaN",
  ])
    expect(() => Money.fromStored(stored, "BRL")).toThrow(InvalidMoneyError);
});
