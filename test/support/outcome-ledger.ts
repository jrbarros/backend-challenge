// The test's own record of what the system promised: every request it saw answered with a success, and every command the queue accepted.
// Balances are expected from this record, never read back from the system under test.

export interface Outcome {
  key: string; // the idempotency key: the identity of a business transaction
  walletId: string;
  kind: string;
  refKind?: string; // for REFUND and ROLLBACK: the kind of the transaction they reverse
  amount: string;
  status: number;
  transactionId?: string;
  replay?: boolean;
  queued?: boolean; // a command the queue accepted: it will be applied once, whenever a consumer gets to it
}

const DECIMAL = /^\d+(\.\d{1,2})?$/;
function cents(amount: string): bigint {
  if (!DECIMAL.test(amount))
    throw new Error(
      `amount "${amount}" is not a decimal string with at most two places`,
    );
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}
function text(value: bigint): string {
  const magnitude = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, "0")}`;
}

// What a transaction does to the balance when something else reverses it: +1 credit, -1 debit.
// shortcut: a REFUND or ROLLBACK that is reversed in turn is taken as a reversal of a BET, a credit, which is what the specs do.
const SIGN: Record<string, bigint> = {
  BET: -1n,
  WIN: 1n,
  REFUND: 1n,
  ROLLBACK: 1n,
};

function effectOf(o: Outcome): bigint {
  const amount = cents(o.amount);
  switch (o.kind) {
    case "BET":
      return -amount;
    case "WIN":
      return amount;
    case "LOSS":
      return 0n;
    case "REFUND":
    case "ROLLBACK": {
      const reversed = o.refKind === undefined ? undefined : SIGN[o.refKind];
      if (reversed === undefined)
        throw new Error(
          `${o.kind} ${o.key} needs a refKind (BET, WIN, REFUND or ROLLBACK): what it reverses decides the direction`,
        );
      return -reversed * amount;
    }
    default:
      throw new Error(`unknown kind ${o.kind} (key ${o.key})`);
  }
}

export class OutcomeLedger {
  private readonly byKey = new Map<
    string,
    { outcome: Outcome; applied: boolean }
  >();

  // An effect counts once per key, whichever way it was learned: a 200 or 201 (a replay too: the answer to the first request may have been
  // lost with the instance that died after the commit) or a command the queue accepted. 202, 4xx and 5xx say nothing was applied.
  record(o: Outcome): void {
    let entry = this.byKey.get(o.key);
    if (!entry) {
      entry = { outcome: o, applied: false };
      this.byKey.set(o.key, entry);
    }
    const first = entry.outcome;
    if (
      first.walletId !== o.walletId ||
      first.kind !== o.kind ||
      first.refKind !== o.refKind ||
      first.amount !== o.amount
    ) {
      throw new Error(
        `key ${o.key} was recorded as ${first.kind} ${first.amount} on ${first.walletId} and again as ${o.kind} ${o.amount} on ${o.walletId}`,
      );
    }
    if (o.status === 200 || o.status === 201 || o.queued === true)
      entry.applied = true;
  }

  expectedBalances(initial: Map<string, string>): Map<string, string> {
    const balances = new Map(
      [...initial].map(([id, amount]) => [id, cents(amount)] as const),
    );
    for (const { outcome, applied } of this.byKey.values()) {
      if (!applied) continue;
      const balance = balances.get(outcome.walletId);
      if (balance === undefined)
        throw new Error(
          `key ${outcome.key} has an effect on wallet ${outcome.walletId}, which the initial balances do not list`,
        );
      balances.set(outcome.walletId, balance + effectOf(outcome));
    }
    return new Map([...balances].map(([id, balance]) => [id, text(balance)]));
  }
}
