// The stable, machine-readable reasons of the design (DESIGN 7). The providers decide whether to resend, correct or give up by them, so
// a name here is a contract: the test pins the list.
export const REJECTION_CODES = [
  'INSUFFICIENT_FUNDS',
  'REVERSAL_WOULD_OVERDRAW', // a reversal that would take the balance below zero: not the same situation as a bet without funds
  'CURRENCY_MISMATCH',
  'PLAYER_WALLET_MISMATCH',
  'BALANCE_LIMIT_EXCEEDED',
  'REFERENCE_MISMATCH',
  'REFERENCE_KIND_NOT_ALLOWED',
  'REFERENCE_NOT_PROCESSED',
  'AMOUNT_MISMATCH',
  'ALREADY_REVERSED',
  'REFERENCE_NOT_FOUND', // the pending transaction expired and its reference never came
  'REFERENCE_NOT_READY', // it expired and its reference exists but has not finished
] as const;
export type RejectionCode = (typeof REJECTION_CODES)[number];

// What a transaction ends with when it is not rejected for a business reason but failed: only a violation of an invariant that is known.
export type FailureCode = RejectionCode | 'INTERNAL_INVARIANT_VIOLATION';
