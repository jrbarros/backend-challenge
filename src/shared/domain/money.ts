// Money: an exact amount in a currency. Cents are a bigint, so there is no rounding to do and nothing is lost above 2^53; the scale is
// fixed at 2. The input contract is strict (one spelling per value, so one hash per request): an amount comes as a string of at most 16
// integer digits and exactly two decimals, never a number.
import { CurrencyMismatchError, InvalidMoneyError } from "./errors";

export interface MoneyProps {
  amount: string;
  currency: string;
}

const INPUT = /^(0|[1-9]\d{0,15})\.(\d{2})$/;
const STORED = /^(\d{1,18})\.(\d{2})$/; // what a numeric(20,2) column gives back for a non-negative value
const CURRENCY = /^[A-Z]{3}$/;

// The capacity of numeric(20,2): 18 integer digits and 2 decimals. A balance cannot go past it, so a credit that would is a business
// outcome (BALANCE_LIMIT_EXCEEDED) and never an overflow error of the database.
export const MAX_BALANCE_CENTS = 10n ** 20n - 1n;

function assertCurrency(currency: unknown): asserts currency is string {
  if (typeof currency !== "string" || !CURRENCY.test(currency))
    throw new InvalidMoneyError(
      "CURRENCY",
      "currency must be three capital letters",
    );
}

function parse(pattern: RegExp, amount: unknown, what: string): bigint {
  if (typeof amount !== "string")
    throw new InvalidMoneyError("NOT_A_STRING", `${what} must be a string`);
  const match = pattern.exec(amount);
  if (!match)
    throw new InvalidMoneyError(
      "FORMAT",
      `${what} is not a decimal string with two decimals`,
    );
  return BigInt(match[1]!) * 100n + BigInt(match[2]!);
}

export class Money {
  private constructor(
    readonly cents: bigint,
    readonly currency: string,
  ) {
    Object.freeze(this);
  }

  // The contract of the API and the queue.
  static from(props: MoneyProps): Money {
    assertCurrency(props?.currency);
    return new Money(parse(INPUT, props.amount, "amount"), props.currency);
  }

  // What the database stores: up to 18 integer digits, never negative.
  static fromStored(amount: string, currency: string): Money {
    assertCurrency(currency);
    return new Money(parse(STORED, amount, "stored amount"), currency);
  }

  static fromCents(cents: bigint, currency: string): Money {
    assertCurrency(currency);
    return new Money(cents, currency);
  }

  static zero(currency: string): Money {
    return Money.fromCents(0n, currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents + other.cents, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents - other.cents, this.currency);
  }

  negate(): Money {
    return new Money(-this.cents, this.currency);
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.cents < other.cents;
  }

  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.cents === other.cents;
  }

  exceedsCapacity(): boolean {
    return this.cents > MAX_BALANCE_CENTS;
  }

  toJSON(): MoneyProps {
    const sign = this.cents < 0n ? "-" : "";
    const abs = this.cents < 0n ? -this.cents : this.cents;
    return {
      amount: `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`,
      currency: this.currency,
    };
  }

  toString(): string {
    const { amount, currency } = this.toJSON();
    return `${amount} ${currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency)
      throw new CurrencyMismatchError(
        `cannot combine ${this.currency} with ${other.currency}`,
      );
  }
}
