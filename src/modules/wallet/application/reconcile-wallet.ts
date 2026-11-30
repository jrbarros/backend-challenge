// Reconciliation: does a wallet add up? One SQL statement over the wallet and its ledger entries, so the wallet and every entry are read from
// one snapshot and a BET that commits in the middle can never show up as a divergence. It is read only and takes no lock.
//
// Cost: O(entries of the wallet) per call (one scan of its ledger, ordered by version). No timing is promised: a wallet with a long history
// takes as long as its history, and nothing here bounds that. The service does not call it by itself; whoever wants to know asks.
//
// Rules (a wallet is consistent when none of them fails; the names are what the log carries):
//   balance-equals-ledger-sum   the stored balance is credits minus debits, summed from amount and direction only (independent of the balances)
//   balance-equals-last-entry   the stored balance is the balance_after of the last entry (0.00 with no entry)
//   version-equals-last-entry   the stored version is the version of the last entry (1 with no entry)
//   first-entry-starts-at-zero  the first entry has balance_before 0.00
//   entry-arithmetic            every entry: balance_after = balance_before plus (CREDIT) or minus (DEBIT) its amount
//   balance-chain               every entry after the first starts at the balance_after of the one before
//   version-sequence            versions are consecutive, starting at 1 (an opening) or 2 (a wallet opened at zero, first movement later)
import type { Reader } from "../../../database/database";
import type { AppMetrics } from "../../observability/metrics";
import type { MoneyProps } from "../../../shared/domain/money";
import { log } from "../../../shared/logger";

export interface ReconciliationResult {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps; // credits minus debits; the database's own number, so it can be below zero when the ledger is wrong
  difference: MoneyProps; // stored minus calculated, computed by the database
  consistent: boolean;
  checkedEntries: number;
}

const RECONCILE = `
with w as (
  select id, currency, balance, version from wallets where id = ?::uuid
), e as (
  select wallet_version, direction, amount, balance_before, balance_after,
         lag(balance_after) over ordered as previous_after,
         lag(wallet_version) over ordered as previous_version,
         row_number() over ordered as n
    from wallet_ledger_entries
   where wallet_id = (select id from w)
  window ordered as (order by wallet_version, created_at, id)
), s as (
  select count(*)::int as entries,
         coalesce(sum(case direction when 'CREDIT' then amount else -amount end), 0)::numeric(38, 2) as calculated,
         (array_agg(balance_after order by n desc))[1] as last_after,
         max(wallet_version) as last_version,
         coalesce(bool_or(n = 1 and balance_before <> 0), false) as bad_anchor,
         coalesce(bool_or(case direction when 'CREDIT' then balance_after <> balance_before + amount else balance_after <> balance_before - amount end), false) as bad_arithmetic,
         coalesce(bool_or(n > 1 and balance_before <> previous_after), false) as bad_chain,
         coalesce(bool_or(case when n = 1 then wallet_version not in (1, 2) else wallet_version <> previous_version + 1 end), false) as bad_versions
    from e
)
select w.currency,
       w.balance::text as stored,
       s.calculated::text as calculated,
       (w.balance - s.calculated)::numeric(38, 2)::text as difference,
       s.entries,
       array_remove(array[
         case when w.balance <> s.calculated then 'balance-equals-ledger-sum' end,
         case when w.balance <> coalesce(s.last_after, 0) then 'balance-equals-last-entry' end,
         case when w.version <> coalesce(s.last_version, 1) then 'version-equals-last-entry' end,
         case when s.bad_anchor then 'first-entry-starts-at-zero' end,
         case when s.bad_arithmetic then 'entry-arithmetic' end,
         case when s.bad_chain then 'balance-chain' end,
         case when s.bad_versions then 'version-sequence' end
       ], null) as failed
  from w cross join s`;

interface Row {
  currency: string;
  stored: string;
  calculated: string;
  difference: string;
  entries: number;
  failed: string[];
}

export class ReconcileWallet {
  constructor(
    private readonly db: Reader,
    private readonly metrics: AppMetrics,
  ) {}

  // `undefined` for a wallet that is not there. A wallet that does not add up is a result, not an error: it is counted and logged once per run.
  async execute(walletId: string): Promise<ReconciliationResult | undefined> {
    const [row] = await this.db.query<Row>(RECONCILE, [walletId]);
    if (!row) return undefined;
    const consistent = row.failed.length === 0;
    if (!consistent) {
      log.error({
        event: "reconciliation_mismatch",
        walletId,
        rules: row.failed,
      });
      this.metrics.reconciliationMismatches.inc();
    }
    return {
      walletId,
      storedBalance: { amount: row.stored, currency: row.currency },
      calculatedBalance: { amount: row.calculated, currency: row.currency },
      difference: { amount: row.difference, currency: row.currency },
      consistent,
      checkedEntries: row.entries,
    };
  }
}
