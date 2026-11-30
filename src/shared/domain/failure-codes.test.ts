import { expect, test } from "bun:test";
import { REJECTION_CODES } from "./failure-codes";

// The taxonomy of DESIGN 7 is a contract with the providers: a rename or a removal here is a breaking change, so it fails a test.
test("the rejection codes are the ones of the design, each once", () => {
  expect([...REJECTION_CODES].sort() as string[]).toEqual(
    [
      "ALREADY_REVERSED",
      "AMOUNT_MISMATCH",
      "BALANCE_LIMIT_EXCEEDED",
      "CURRENCY_MISMATCH",
      "INSUFFICIENT_FUNDS",
      "PLAYER_WALLET_MISMATCH",
      "REFERENCE_KIND_NOT_ALLOWED",
      "REFERENCE_MISMATCH",
      "REFERENCE_NOT_FOUND",
      "REFERENCE_NOT_PROCESSED",
      "REFERENCE_NOT_READY",
      "REVERSAL_WOULD_OVERDRAW",
    ].sort(),
  );
  expect(new Set(REJECTION_CODES).size).toBe(REJECTION_CODES.length);
});
