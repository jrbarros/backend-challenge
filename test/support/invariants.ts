// Ledger and wallet invariants over the tables of TEST-DESIGN section 3. A violation is a bug in the app, whatever the test was about,
// so a test that registers a wallet ends with these checks: the preload runs assertRegisteredWalletsConsistent after every test.
import type { SqlClient } from "./sql";

export class InvariantViolation extends Error {
  constructor(violations: string[]) {
    const shown = violations.slice(0, 20).map((v) => `  - ${v}`);
    if (violations.length > 20)
      shown.push(`  ... and ${violations.length - 20} more`);
    super(`invariant violated:\n${shown.join("\n")}`);
    this.name = "InvariantViolation";
  }
}

interface Rule {
  name: string;
  sql: string; // $1 is the wallet to check, or null for all of them; one row (subject, detail) per violation
}
const wallet = (column: string) =>
  `($1::text is null or ${column}::text = $1::text)`;
const net = `sum(case direction when 'CREDIT' then amount when 'DEBIT' then -amount end)`;

const WALLET_EXISTS: Rule = {
  name: "wallet-exists",
  sql: `select 'wallet ' || $1::text as subject, 'no such wallet' as detail where $1::text is not null and not exists (select 1 from wallets where id::text = $1::text)`,
};

const WALLET_RULES: Rule[] = [
  {
    name: "balance-equals-ledger-sum",
    sql: `select 'wallet ' || w.id as subject, format('balance %s, ledger credits - debits %s', w.balance, coalesce(l.net, 0)) as detail
          from wallets w left join (select wallet_id, ${net} as net from wallet_ledger_entries group by wallet_id) l on l.wallet_id = w.id
          where ${wallet("w.id")} and w.balance <> coalesce(l.net, 0)`,
  },
  {
    name: "balance-equals-last-balance-after",
    sql: `select 'wallet ' || w.id as subject, format('balance %s, balance_after of the last entry %s', w.balance, coalesce(l.balance_after, 0)) as detail
          from wallets w left join lateral (select balance_after from wallet_ledger_entries e where e.wallet_id = w.id order by e.wallet_version desc limit 1) l on true
          where ${wallet("w.id")} and w.balance <> coalesce(l.balance_after, 0)`,
  },
  {
    // consecutive and unique versions, the last one is the wallet's, the first is 1 for an OPENING credit and 2 otherwise; no entries means version 1
    name: "versions-consecutive",
    sql: `select 'wallet ' || w.id as subject,
                 case when v.n is null then format('wallet version %s but no entries (it must be 1)', w.version)
                      else format('wallet version %s, %s entries with versions %s to %s (%s distinct), the first entry is a %s', w.version, v.n, v.lo, v.hi, v.nd, v.first_kind) end as detail
          from wallets w
          left join (select e.wallet_id, count(*) as n, count(distinct e.wallet_version) as nd, min(e.wallet_version) as lo, max(e.wallet_version) as hi,
                            (array_agg(t.kind order by e.wallet_version))[1] as first_kind
                     from wallet_ledger_entries e left join wager_transactions t on t.id = e.transaction_id group by e.wallet_id) v on v.wallet_id = w.id
          where ${wallet("w.id")} and (
            (v.n is null and w.version <> 1)
            or (v.n is not null and (v.n <> v.nd or v.hi - v.lo + 1 <> v.n or v.hi <> w.version or v.lo <> case when v.first_kind = 'OPENING' then 1 else 2 end)))`,
  },
  {
    name: "entry-arithmetic",
    sql: `select 'wallet ' || e.wallet_id as subject, format('entry %s (%s %s): balance_before %s, balance_after %s', e.id, e.direction, e.amount, e.balance_before, e.balance_after) as detail
          from wallet_ledger_entries e
          where ${wallet("e.wallet_id")}
            and (case e.direction when 'CREDIT' then e.balance_before + e.amount when 'DEBIT' then e.balance_before - e.amount end) is distinct from e.balance_after`,
  },
  {
    name: "one-entry-per-transaction",
    sql: `select 'wallet ' || e.wallet_id as subject, format('transaction %s has %s entries', e.transaction_id, count(*)) as detail
          from wallet_ledger_entries e where ${wallet("e.wallet_id")} group by e.wallet_id, e.transaction_id having count(*) > 1`,
  },
  {
    // a transaction of 0.00 moves nothing, so it needs no entry
    name: "processed-has-one-entry",
    sql: `select 'wallet ' || t.wallet_id as subject, format('%s %s of %s is PROCESSED and has %s ledger entries (one expected)', t.kind, t.id, t.amount, count(e.id)) as detail
          from wager_transactions t left join wallet_ledger_entries e on e.transaction_id = t.id and e.wallet_id = t.wallet_id
          where ${wallet("t.wallet_id")} and t.status = 'PROCESSED' and t.kind <> 'LOSS' and t.amount > 0
          group by t.id, t.wallet_id, t.kind, t.amount having count(e.id) <> 1`,
  },
  {
    name: "unprocessed-has-no-entry",
    sql: `select 'wallet ' || t.wallet_id as subject, format('%s %s is %s and has a ledger entry', t.kind, t.id, t.status) as detail
          from wager_transactions t join wallet_ledger_entries e on e.transaction_id = t.id and e.wallet_id = t.wallet_id
          where ${wallet("t.wallet_id")} and (t.status <> 'PROCESSED' or t.kind = 'LOSS')
          group by t.id, t.wallet_id, t.kind, t.status`,
  },
  {
    name: "balance-not-negative",
    sql: `select 'wallet ' || w.id as subject, format('balance %s', w.balance) as detail from wallets w where ${wallet("w.id")} and w.balance < 0`,
  },
];

const SYSTEM_RULES: Rule[] = [
  {
    name: "money-conserved",
    sql: `select 'system' as subject, format('sum of balances %s, credits - debits over all entries %s', b.total, coalesce(l.net, 0)) as detail
          from (select coalesce(sum(balance), 0) as total from wallets) b, (select ${net} as net from wallet_ledger_entries) l
          where $1::text is null and b.total <> coalesce(l.net, 0)`, // a rule about all wallets: it has nothing to say about one
  },
];

async function violations(
  sql: SqlClient,
  walletId: string | null,
  rules: Rule[],
): Promise<string[]> {
  const found: string[] = [];
  for (const rule of rules) {
    for (const row of await sql.query<{ subject: string; detail: string }>(
      rule.sql,
      [walletId],
    ))
      found.push(`${rule.name}: ${row.subject}: ${row.detail}`);
  }
  return found;
}

export async function assertWalletConsistent(
  sql: SqlClient,
  walletId: string,
): Promise<void> {
  const found = await violations(sql, walletId, [
    WALLET_EXISTS,
    ...WALLET_RULES,
  ]);
  if (found.length) throw new InvariantViolation(found);
}

// Every wallet, and the rule that spans them: the balances add up to what the ledger moved.
export async function assertSystemConsistent(sql: SqlClient): Promise<void> {
  const found = await violations(sql, null, [...WALLET_RULES, ...SYSTEM_RULES]);
  if (found.length) throw new InvariantViolation(found);
}

const registered: { sql: SqlClient; walletId: string }[] = [];
// Register a wallet while its database is alive: the preload checks it when the test ends.
export function registerWallet(sql: SqlClient, walletId: string): void {
  registered.push({ sql, walletId });
}
// Checks every registered wallet and empties the registry, so a failure is reported once, by the test that caused it.
export async function assertRegisteredWalletsConsistent(): Promise<void> {
  const found: string[] = [];
  for (const { sql, walletId } of registered.splice(0))
    found.push(
      ...(await violations(sql, walletId, [WALLET_EXISTS, ...WALLET_RULES])),
    );
  if (found.length) throw new InvariantViolation(found);
}
