# 0003. Money is a bigint of cents; the database column is numeric(20,2) read as a string

**Status:** accepted

## Context

The challenge forbids `number`, `float` and `double` for money and asks for the mapping of `Money` to be justified. Three things can go wrong on the way: `decimal.js`, whose default precision of 20 significant digits rounds a result that needs more, without an error; the ORM's own decimal type, whose exactness depends on the version; and `numeric`, which accepts `NaN`, so that `CHECK (balance >= 0)` lets it through.

## Decision

- `Money` holds **cents as a `bigint`**, with a fixed scale of 2 and a currency of three capital letters. Every operation returns a new instance; two currencies in one operation are a domain error; no path of `Money` goes through `number` (a test reads the source for it).
- The input contract is strict: an amount is a **string** `^(0|[1-9]\d{0,15})\.\d{2}$`. `"25"`, `"25.5"`, `"01.00"`, `"+1.00"`, `"1e3"`, `NaN`, `Infinity`, the empty string and a JSON number are refused as they are and never normalised (normalising would give one value two spellings, and two hashes of the same request).
- The database stores `numeric(20,2)`; the application reads it as **text** and builds the `Money` with `Money.fromStored`, without a decimal type of the ORM (ADR 0001). Balances may reach 18 integer digits, one transaction at most 16.
- The **ceiling of a balance is the capacity of the column**: a credit that would pass `999999999999999999.99` is a business outcome, `REJECTED/BALANCE_LIMIT_EXCEEDED`, decided by the pure rule before any SQL runs; the overflow error of the database (`22003`) is never the way it is found out.
- Every check on a `numeric` in the schema also refuses `NaN`.

## Consequences

- Sums are exact at any size (a test adds `0.01` to a balance of 18 integer digits and to `9007199254740993.00`, which a double cannot hold), and no precision setting exists to get wrong.
- The cost is a conversion at the two borders (the API and the queue on one side, the row mapper on the other), both covered by tests with the boundary values.
- The skeleton of the challenge types the private field as `Decimal`; the field here is `cents: bigint`. The public contract (`from`, `add`, `subtract`, `toJSON`, ...) is the one of the skeleton.
- Rejected: `decimal.js` or `big.js` (a dependency and a precision to configure, for what a bigint does exactly), the ORM's decimal type (version-dependent), `number` of cents (loses exactness above 2^53 cents, which a balance can reach).
