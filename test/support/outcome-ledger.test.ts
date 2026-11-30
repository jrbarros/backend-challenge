import { expect, test } from "bun:test";
import { OutcomeLedger } from "./outcome-ledger";

const base = { walletId: "w-1", amount: "25.00" };
const initial = (entries: Record<string, string> = { "w-1": "1000.00" }) =>
  new Map(Object.entries(entries));
const balanceOf = (ledger: OutcomeLedger, id = "w-1", start = "1000.00") =>
  ledger.expectedBalances(initial({ [id]: start })).get(id);

test("replays do not add an effect", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  });
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 200,
    transactionId: "t-1",
    replay: true,
  });
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 200,
    transactionId: "t-1",
    replay: true,
  });
  expect(balanceOf(ledger)).toBe("975.00");
});

test("a replay whose first response was never seen counts once: the instance died after the commit and before it answered", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 200,
    transactionId: "t-1",
    replay: true,
  });
  expect(balanceOf(ledger)).toBe("975.00");
});

test.each([[422], [202], [409], [400], [503]])(
  "a %i response adds no effect",
  (status) => {
    const ledger = new OutcomeLedger();
    ledger.record({
      ...base,
      key: "k-1",
      kind: "BET",
      status,
      transactionId: status === 202 ? "t-1" : undefined,
    });
    expect(balanceOf(ledger)).toBe("1000.00");
  },
);

test("expected balances follow BET debit, WIN credit, REFUND credit", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-bet",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  });
  expect(balanceOf(ledger)).toBe("975.00");
  ledger.record({
    ...base,
    key: "k-win",
    kind: "WIN",
    amount: "10.00",
    status: 201,
    transactionId: "t-2",
  });
  expect(balanceOf(ledger)).toBe("985.00");
  ledger.record({
    ...base,
    key: "k-refund",
    kind: "REFUND",
    refKind: "BET",
    status: 201,
    transactionId: "t-3",
  });
  expect(balanceOf(ledger)).toBe("1010.00");
});

test("a reversal goes the other way from what it reverses; a LOSS moves nothing", () => {
  const effect = (kind: string, refKind?: string, amount = "25.00") => {
    const ledger = new OutcomeLedger();
    ledger.record({
      ...base,
      key: "k",
      kind,
      refKind,
      amount,
      status: 201,
      transactionId: "t",
    });
    return balanceOf(ledger);
  };
  expect(effect("REFUND", "BET")).toBe("1025.00");
  expect(effect("ROLLBACK", "BET")).toBe("1025.00");
  expect(effect("REFUND", "WIN")).toBe("975.00");
  expect(effect("ROLLBACK", "WIN")).toBe("975.00");
  expect(effect("ROLLBACK", "REFUND")).toBe("975.00"); // a refund of a bet was a credit
  expect(effect("ROLLBACK", "ROLLBACK")).toBe("975.00");
  expect(effect("LOSS")).toBe("1000.00");
});

test("a command queued on SQS counts once by its key, and once more is not an effect", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 202,
    queued: true,
  });
  expect(balanceOf(ledger)).toBe("975.00");
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  }); // the same transaction answered over HTTP too
  ledger.record({
    ...base,
    key: "k-2",
    kind: "BET",
    status: 202,
    queued: true,
  });
  expect(balanceOf(ledger)).toBe("950.00");
});

test("amounts are decimal strings: no floating point, whatever the scale of the values", () => {
  const ledger = new OutcomeLedger();
  for (const [i, amount] of ["0.10", "0.20", "3", "0.7"].entries())
    ledger.record({
      ...base,
      key: `k-${i}`,
      kind: "WIN",
      amount,
      status: 201,
      transactionId: `t-${i}`,
    });
  expect(balanceOf(ledger, "w-1", "0.00")).toBe("4.00"); // 0.10 + 0.20 + 3 + 0.7
  expect(balanceOf(new OutcomeLedger(), "w-1", "12.5")).toBe("12.50");
});

test("every wallet of the initial balances is in the answer, the ones without effects with their initial balance", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  });
  const balances = ledger.expectedBalances(
    initial({ "w-1": "1000.00", "w-2": "50.00" }),
  );
  expect([...balances]).toEqual([
    ["w-1", "975.00"],
    ["w-2", "50.00"],
  ]);
});

test("a balance that goes below zero keeps its sign", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    amount: "30.25",
    status: 201,
    transactionId: "t-1",
  });
  expect(balanceOf(ledger, "w-1", "10.00")).toBe("-20.25");
});

test("the same key recorded with other data is a mistake of the spec, and so are an unknown wallet, kind or amount", () => {
  const ledger = new OutcomeLedger();
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  });
  expect(() =>
    ledger.record({
      ...base,
      key: "k-1",
      kind: "WIN",
      status: 201,
      transactionId: "t-1",
    }),
  ).toThrow(/key k-1/);
  expect(() =>
    ledger.record({
      ...base,
      key: "k-1",
      amount: "26.00",
      kind: "BET",
      status: 201,
      transactionId: "t-1",
    }),
  ).toThrow(/key k-1/);
  expect(() =>
    ledger.record({
      ...base,
      key: "k-1",
      walletId: "w-2",
      kind: "BET",
      status: 201,
      transactionId: "t-1",
    }),
  ).toThrow(/key k-1/);
  const reversal = new OutcomeLedger();
  reversal.record({
    ...base,
    key: "k-r",
    kind: "REFUND",
    refKind: "BET",
    status: 201,
    transactionId: "t-r",
  });
  expect(() =>
    reversal.record({
      ...base,
      key: "k-r",
      kind: "REFUND",
      refKind: "WIN",
      status: 201,
      transactionId: "t-r",
    }),
  ).toThrow(/key k-r/);
  expect(() => ledger.expectedBalances(initial({ "w-9": "1.00" }))).toThrow(
    /w-1/,
  ); // an effect on a wallet it was not told about
  const odd = new OutcomeLedger();
  odd.record({
    ...base,
    key: "k-2",
    kind: "TELEPORT",
    status: 201,
    transactionId: "t-2",
  });
  expect(() => odd.expectedBalances(initial())).toThrow(/TELEPORT/);
  const noRef = new OutcomeLedger();
  noRef.record({
    ...base,
    key: "k-3",
    kind: "REFUND",
    status: 201,
    transactionId: "t-3",
  });
  expect(() => noRef.expectedBalances(initial())).toThrow(/REFUND.*refKind/);
  const badAmount = new OutcomeLedger();
  badAmount.record({
    ...base,
    key: "k-4",
    kind: "BET",
    amount: "1.005",
    status: 201,
    transactionId: "t-4",
  });
  expect(() => badAmount.expectedBalances(initial())).toThrow(/1\.005/);
});

test("a key recorded as rejected first and applied later (a retry that got through) counts as applied", () => {
  const ledger = new OutcomeLedger();
  ledger.record({ ...base, key: "k-1", kind: "BET", status: 503 });
  ledger.record({
    ...base,
    key: "k-1",
    kind: "BET",
    status: 201,
    transactionId: "t-1",
  });
  expect(balanceOf(ledger)).toBe("975.00");
});
