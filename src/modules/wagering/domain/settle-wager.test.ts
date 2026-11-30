// The rule of the five kinds as a table: one row per rule of the spec and of the design, named by the id of TEST-DESIGN section 4.
import { expect, test } from "bun:test";
import { DomainError } from "../../../shared/domain/errors";
import { Money } from "../../../shared/domain/money";
import {
  type Decision,
  type Reference,
  type ReferenceView,
  type RequestView,
  settleWager,
  type WalletView,
} from "./settle-wager";
import type {
  SubmittedKind,
  WagerKind,
  WagerStatus,
} from "./wager-transaction";

const money = (amount: string, currency = "BRL") =>
  Money.from({ amount, currency });
const wallet = (
  balance = "100.00",
  o: Partial<WalletView> = {},
): WalletView => ({
  id: "w-1",
  playerId: "p-1",
  currency: "BRL",
  balance: Money.fromStored(balance, "BRL"),
  ...o,
});
const request = (
  kind: SubmittedKind,
  amount = "10.00",
  o: Partial<RequestView> = {},
): RequestView => ({
  providerId: "provider-a",
  playerId: "p-1",
  walletId: "w-1",
  roundId: "round-1",
  kind,
  money: money(amount),
  ...(kind === "REFUND" || kind === "ROLLBACK"
    ? { referenceExternalTransactionId: "ext-0" }
    : {}),
  ...o,
});
const ref = (kind: WagerKind, o: Partial<ReferenceView> = {}): Reference => ({
  found: true,
  view: {
    id: "ref-1",
    providerId: "provider-a",
    playerId: "p-1",
    walletId: "w-1",
    roundId: "round-1",
    kind,
    status: "PROCESSED",
    money: money("10.00"),
    reversed: false,
    ...o,
  },
});
const absent: Reference = { found: false };
const show = (d: Decision): unknown =>
  d.action === "APPLY"
    ? {
        action: d.action,
        direction: d.direction,
        amount: d.amount.toJSON().amount,
        reference: d.referenceTransactionId,
      }
    : d;
const settle = (
  w: WalletView,
  r: RequestView,
  reference: Reference = absent,
): unknown => show(settleWager(w, r, reference));
const reject = (code: string) => ({ action: "REJECT", code });
const apply = (
  direction: "CREDIT" | "DEBIT",
  amount: string,
  reference?: string,
) => ({ action: "APPLY", direction, amount, reference });
const WAIT = { action: "WAIT" };

// U-R1, U-R2
test("BET debits, and with too little balance is INSUFFICIENT_FUNDS; the whole balance is enough", () => {
  expect(settle(wallet("100.00"), request("BET", "10.00"))).toEqual(
    apply("DEBIT", "10.00"),
  );
  expect(settle(wallet("100.00"), request("BET", "100.00"))).toEqual(
    apply("DEBIT", "100.00"),
  );
  expect(settle(wallet("100.00"), request("BET", "100.01"))).toEqual(
    reject("INSUFFICIENT_FUNDS"),
  );
  expect(settle(wallet("0.00"), request("BET", "0.01"))).toEqual(
    reject("INSUFFICIENT_FUNDS"),
  );
});

test("a BET ignores the reference it may carry, and does not wait for it", () => {
  expect(
    settle(
      wallet(),
      request("BET", "10.00", { referenceExternalTransactionId: "whatever" }),
      absent,
    ),
  ).toEqual(apply("DEBIT", "10.00"));
});

// U-R3, U-R4
test("WIN credits, with no reference or with the BET of the same round", () => {
  expect(settle(wallet(), request("WIN", "30.00"))).toEqual(
    apply("CREDIT", "30.00"),
  );
  expect(
    settle(
      wallet(),
      request("WIN", "30.00", { referenceExternalTransactionId: "ext-0" }),
      ref("BET"),
    ),
  ).toEqual(apply("CREDIT", "30.00", "ref-1"));
});

test("two WIN on one BET are both applied: only reversals are single-use", () => {
  const first = settle(
    wallet(),
    request("WIN", "30.00", { referenceExternalTransactionId: "ext-0" }),
    ref("BET"),
  ) as { action: string };
  const second = settle(
    wallet("130.00"),
    request("WIN", "5.00", { referenceExternalTransactionId: "ext-0" }),
    ref("BET"),
  ) as { action: string };
  expect([first.action, second.action]).toEqual(["APPLY", "APPLY"]);
});

test("a WIN or LOSS that refers to something that is not a BET is REFERENCE_KIND_NOT_ALLOWED", () => {
  for (const kind of ["WIN", "LOSS"] as const) {
    for (const referenced of [
      "WIN",
      "LOSS",
      "REFUND",
      "ROLLBACK",
      "OPENING",
    ] as WagerKind[]) {
      expect(
        settle(
          wallet(),
          request(kind, "1.00", { referenceExternalTransactionId: "ext-0" }),
          ref(referenced),
        ),
      ).toEqual(reject("REFERENCE_KIND_NOT_ALLOWED"));
    }
  }
});

// U-R5
test("LOSS moves nothing, with an amount of 0.00 or more, and keeps the reference it carries", () => {
  expect(settle(wallet(), request("LOSS", "0.00"))).toEqual({
    action: "NO_BALANCE_EFFECT",
  });
  expect(settle(wallet(), request("LOSS", "10.00"))).toEqual({
    action: "NO_BALANCE_EFFECT",
  });
  expect(
    settle(
      wallet(),
      request("LOSS", "10.00", { referenceExternalTransactionId: "ext-0" }),
      ref("BET"),
    ),
  ).toEqual({ action: "NO_BALANCE_EFFECT", referenceTransactionId: "ref-1" });
});

// U-R6, U-R7
test("REFUND credits the BET it refers to and refers to nothing else", () => {
  expect(settle(wallet(), request("REFUND"), ref("BET"))).toEqual(
    apply("CREDIT", "10.00", "ref-1"),
  );
  for (const referenced of [
    "WIN",
    "LOSS",
    "REFUND",
    "ROLLBACK",
    "OPENING",
  ] as WagerKind[])
    expect(settle(wallet(), request("REFUND"), ref(referenced))).toEqual(
      reject("REFERENCE_KIND_NOT_ALLOWED"),
    );
});

test("ROLLBACK reverses a BET, a WIN or a REFUND and nothing else", () => {
  for (const referenced of ["BET", "WIN", "REFUND"] as WagerKind[])
    expect(
      settle(wallet(), request("ROLLBACK"), ref(referenced)),
    ).toMatchObject({ action: "APPLY" });
  for (const referenced of ["LOSS", "ROLLBACK", "OPENING"] as WagerKind[])
    expect(settle(wallet(), request("ROLLBACK"), ref(referenced))).toEqual(
      reject("REFERENCE_KIND_NOT_ALLOWED"),
    );
});

// U-R8: the direction is the inverse of the entry of the reference
test("ROLLBACK of a BET credits, of a WIN debits, of a REFUND debits (crediting a REFUND back would create money)", () => {
  expect(settle(wallet(), request("ROLLBACK"), ref("BET"))).toEqual(
    apply("CREDIT", "10.00", "ref-1"),
  );
  expect(settle(wallet(), request("ROLLBACK"), ref("WIN"))).toEqual(
    apply("DEBIT", "10.00", "ref-1"),
  );
  expect(settle(wallet(), request("ROLLBACK"), ref("REFUND"))).toEqual(
    apply("DEBIT", "10.00", "ref-1"),
  );
});

// U-R9
test("a reversal must be of exactly the amount of its reference", () => {
  for (const amount of ["9.99", "10.01", "5.00"]) {
    expect(settle(wallet(), request("REFUND", amount), ref("BET"))).toEqual(
      reject("AMOUNT_MISMATCH"),
    );
    expect(settle(wallet(), request("ROLLBACK", amount), ref("WIN"))).toEqual(
      reject("AMOUNT_MISMATCH"),
    );
  }
});

// U-R10
test("a reversal that would take the balance below zero is REVERSAL_WOULD_OVERDRAW, never INSUFFICIENT_FUNDS", () => {
  for (const referenced of ["WIN", "REFUND"] as WagerKind[]) {
    expect(
      settle(wallet("9.99"), request("ROLLBACK"), ref(referenced)),
    ).toEqual(reject("REVERSAL_WOULD_OVERDRAW"));
    expect(
      settle(wallet("10.00"), request("ROLLBACK"), ref(referenced)),
    ).toEqual(apply("DEBIT", "10.00", "ref-1")); // down to exactly zero
  }
  expect(settle(wallet("0.00"), request("ROLLBACK"), ref("BET"))).toEqual(
    apply("CREDIT", "10.00", "ref-1"),
  ); // a credit never overdraws
});

// U-R11
test("a reference that has been reversed already, by any kind, is ALREADY_REVERSED", () => {
  const reversed = { reversed: true };
  expect(settle(wallet(), request("REFUND"), ref("BET", reversed))).toEqual(
    reject("ALREADY_REVERSED"),
  ); // BET, ROLLBACK(BET), REFUND(BET)
  expect(settle(wallet(), request("ROLLBACK"), ref("BET", reversed))).toEqual(
    reject("ALREADY_REVERSED"),
  ); // BET, REFUND, ROLLBACK(BET): the case of the literal reading of the spec
  expect(settle(wallet(), request("ROLLBACK"), ref("WIN", reversed))).toEqual(
    reject("ALREADY_REVERSED"),
  );
  expect(
    settle(wallet(), request("ROLLBACK"), ref("REFUND", reversed)),
  ).toEqual(reject("ALREADY_REVERSED"));
});

// U-R12
test("the reference must belong to the same provider, player, wallet, currency and round: one row each", () => {
  const mismatches: Partial<ReferenceView>[] = [
    { providerId: "provider-b" },
    { playerId: "p-2" },
    { walletId: "w-2" },
    { money: money("10.00", "USD") },
    { roundId: "round-2" },
  ];
  for (const mismatch of mismatches) {
    expect(settle(wallet(), request("REFUND"), ref("BET", mismatch))).toEqual(
      reject("REFERENCE_MISMATCH"),
    );
    expect(settle(wallet(), request("ROLLBACK"), ref("WIN", mismatch))).toEqual(
      reject("REFERENCE_MISMATCH"),
    );
    expect(
      settle(
        wallet(),
        request("WIN", "5.00", { referenceExternalTransactionId: "ext-0" }),
        ref("BET", mismatch),
      ),
    ).toEqual(reject("REFERENCE_MISMATCH"));
  }
});

test("a mismatch is judged before the reference has finished: a pending reference of another wallet is rejected now, not awaited", () => {
  expect(
    settle(
      wallet(),
      request("REFUND"),
      ref("BET", { walletId: "w-2", status: "PENDING_REFERENCE" }),
    ),
  ).toEqual(reject("REFERENCE_MISMATCH"));
  expect(
    settle(
      wallet(),
      request("REFUND"),
      ref("WIN", { status: "PENDING_REFERENCE" }),
    ),
  ).toEqual(reject("REFERENCE_KIND_NOT_ALLOWED"));
});

// U-R13
test("an absent or unfinished reference waits; a rejected or failed one is REFERENCE_NOT_PROCESSED", () => {
  const needing = [
    request("REFUND"),
    request("ROLLBACK"),
    request("WIN", "5.00", { referenceExternalTransactionId: "ext-0" }),
    request("LOSS", "5.00", { referenceExternalTransactionId: "ext-0" }),
  ];
  for (const r of needing) {
    expect(settle(wallet(), r, absent)).toEqual(WAIT);
    for (const status of ["PENDING", "PENDING_REFERENCE"] as WagerStatus[])
      expect(settle(wallet(), r, ref("BET", { status }))).toEqual(WAIT);
    for (const status of ["REJECTED", "FAILED"] as WagerStatus[])
      expect(settle(wallet(), r, ref("BET", { status }))).toEqual(
        reject("REFERENCE_NOT_PROCESSED"),
      );
  }
});

// U-R16
test("a REFUND of a BET that also has a WIN is accepted: the WIN is not in the way of the refund, which is documented and not forbidden", () => {
  expect(settle(wallet("130.00"), request("REFUND"), ref("BET"))).toEqual(
    apply("CREDIT", "10.00", "ref-1"),
  );
});

// U-C1
test("a request in another currency than its wallet is CURRENCY_MISMATCH, whatever the kind, before the reference is looked at", () => {
  const usd = (kind: SubmittedKind) =>
    request(kind, "1.00", { money: money("1.00", "USD") });
  for (const kind of ["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"] as const)
    expect(settle(wallet(), usd(kind), absent)).toEqual(
      reject("CURRENCY_MISMATCH"),
    );
});

test("another player than the owner of the wallet is PLAYER_WALLET_MISMATCH, and it is judged before the currency", () => {
  expect(settle(wallet(), request("BET", "1.00", { playerId: "p-2" }))).toEqual(
    reject("PLAYER_WALLET_MISMATCH"),
  );
  expect(
    settle(
      wallet(),
      request("BET", "1.00", { playerId: "p-2", money: money("1.00", "USD") }),
    ),
  ).toEqual(reject("PLAYER_WALLET_MISMATCH"));
});

test("a credit that would take the balance past the capacity of the column is BALANCE_LIMIT_EXCEEDED, and one that lands on it is accepted", () => {
  const nearlyFull = wallet("999999999999999999.89"); // room for 0.10 and no more
  expect(settle(nearlyFull, request("WIN", "0.09"))).toEqual(
    apply("CREDIT", "0.09"),
  );
  expect(settle(nearlyFull, request("WIN", "0.10"))).toEqual(
    apply("CREDIT", "0.10"),
  ); // 999999999999999999.99 itself
  expect(settle(nearlyFull, request("WIN", "0.11"))).toEqual(
    reject("BALANCE_LIMIT_EXCEEDED"),
  );
  expect(
    settle(
      nearlyFull,
      request("REFUND", "0.11"),
      ref("BET", { money: money("0.11") }),
    ),
  ).toEqual(reject("BALANCE_LIMIT_EXCEEDED"));
  expect(
    settle(
      nearlyFull,
      request("ROLLBACK", "0.11"),
      ref("BET", { money: money("0.11") }),
    ),
  ).toEqual(reject("BALANCE_LIMIT_EXCEEDED"));
});

test("a REFUND or ROLLBACK that carries no reference text is a programming error", () => {
  const noReference = {
    ...request("REFUND"),
    referenceExternalTransactionId: undefined,
  };
  expect(() => settleWager(wallet(), noReference, absent)).toThrow(DomainError);
});

// purity
test("the same inputs give the same decision, and the inputs are not touched", () => {
  const frozen = <T extends object>(o: T): T => Object.freeze(o);
  const w = frozen(wallet("100.00"));
  const r = frozen(request("ROLLBACK"));
  const reference: Reference = frozen({
    found: true,
    view: frozen({ ...(ref("WIN") as { view: ReferenceView }).view }),
  });
  const first = show(settleWager(w, r, reference));
  expect(show(settleWager(w, r, reference))).toEqual(first);
  expect(w.balance.toJSON().amount).toBe("100.00");
});
