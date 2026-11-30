// The honesty of the load test: after the run, what the system holds is compared with what the client was promised (its own record, never the
// system's word) and with the rules the data must obey whatever happened. Any divergence makes the run invalid.
import {
  assertSystemConsistent,
  InvariantViolation,
} from "../../support/invariants";
import type { OutcomeLedger } from "../../support/outcome-ledger";
import type { SqlClient } from "../../support/sql";

export interface Divergence {
  rule: string;
  walletId?: string;
  detail: string;
}

// '985.00' and '985.0000' are the same money: trailing zeros after the point do not count.
const same = (a: string, b: string) => {
  const trim = (x: string) => x.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return trim(a) === trim(b);
};
const net = `sum(case direction when 'CREDIT' then amount when 'DEBIT' then -amount end)`;

export async function reconcileRun(
  sql: SqlClient,
  outcomes: OutcomeLedger,
  initial: Map<string, string>,
): Promise<{ ok: boolean; wallets: number; divergences: Divergence[] }> {
  const divergences: Divergence[] = [];
  const expected = outcomes.expectedBalances(initial); // a record that contradicts itself is a bug of the run and it throws here

  const rows = await sql.query<{ id: string; balance: string; ledger: string }>(
    `select w.id::text as id, w.balance::text as balance,
            coalesce((select ${net} from wallet_ledger_entries e where e.wallet_id = w.id), 0)::text as ledger
     from wallets w where w.id::text = any($1::text[])`,
    [[...initial.keys()]],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [walletId, want] of expected) {
    const row = byId.get(walletId);
    if (!row) {
      divergences.push({
        rule: "wallet-exists",
        walletId,
        detail: `the client has this wallet (balance expected ${want}) and the system does not`,
      });
      continue;
    }
    if (!same(row.balance, want))
      divergences.push({
        rule: "balance-matches-record",
        walletId,
        detail: `balance ${row.balance} in the system, ${want} from what the client was promised`,
      });
    if (!same(row.ledger, row.balance))
      divergences.push({
        rule: "ledger-sum-matches-balance",
        walletId,
        detail: `ledger credits - debits ${row.ledger}, balance ${row.balance}`,
      });
  }

  for (const d of await sql.query<{
    provider_id: string;
    idempotency_key: string;
    n: number;
  }>(
    "select provider_id, idempotency_key, count(*)::int as n from wager_transactions group by provider_id, idempotency_key having count(*) > 1",
  )) {
    divergences.push({
      rule: "one-transaction-per-key",
      detail: `key ${d.idempotency_key} of ${d.provider_id} has ${d.n} transactions`,
    });
  }

  const [money] = await sql.query<{ total: string; moved: string }>(
    `select coalesce((select sum(balance) from wallets), 0)::text as total, coalesce((select ${net} from wallet_ledger_entries), 0)::text as moved`,
  );
  if (!same(money!.total, money!.moved))
    divergences.push({
      rule: "money-conserved",
      detail: `the balances add up to ${money!.total} and the ledger moved ${money!.moved}`,
    });

  try {
    await assertSystemConsistent(sql);
  } catch (error) {
    if (!(error instanceof InvariantViolation)) throw error;
    divergences.push({ rule: "invariants", detail: error.message });
  }
  return { ok: divergences.length === 0, wallets: initial.size, divergences };
}
