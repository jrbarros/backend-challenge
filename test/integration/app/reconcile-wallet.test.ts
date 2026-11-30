// The reconciliation in the test process (plan 4, task 9): it is one statement, it counts and logs a mismatch once per run, it logs nothing for
// a wallet that adds up. The same numbers through HTTP are in test/integration/http/reconcile.test.ts.
import { expect, test } from "bun:test";
import { ReconcileWallet } from "../../../src/modules/wallet/application/reconcile-wallet";
import { AppMetrics } from "../../../src/modules/observability/metrics";
import { configureLogger } from "../../../src/shared/logger";
import { useAppDb } from "../../support/app-db";
import { uuid } from "../../support/builders";
import { seedWalletWithBet } from "../schema/_rows";

const appDb = useAppDb();
const lines: string[] = [];
configureLogger({
  level: "info",
  instanceId: "test",
  destination: { write: (chunk: string) => void lines.push(chunk) },
});
const mine = (walletId: string) =>
  lines
    .filter((l) => l.includes(walletId))
    .map(
      (l) =>
        JSON.parse(l) as { level: string; event: string; rules?: string[] },
    );

test("it is one statement, and a wallet that adds up counts and logs nothing", async () => {
  const { db, url, queries } = await appDb();
  const metrics = new AppMetrics();
  const { wallet } = await seedWalletWithBet(url);
  const before = queries.length;
  const result = await new ReconcileWallet(db, metrics).execute(wallet.id);
  expect(queries.length - before).toBe(1);
  expect(result).toEqual({
    walletId: wallet.id,
    storedBalance: { amount: "90.00", currency: "BRL" },
    calculatedBalance: { amount: "90.00", currency: "BRL" },
    difference: { amount: "0.00", currency: "BRL" },
    consistent: true,
    checkedEntries: 2,
  });
  expect(
    await metrics.reconciliationMismatches
      .get()
      .then((m) => m.values[0]?.value ?? 0),
  ).toBe(0);
  expect(mine(wallet.id)).toEqual([]);
});

test("a wallet that does not add up: the difference is the database's, the counter moves by one per run, and each run logs one error with the rules", async () => {
  const { db, url, owner } = await appDb();
  const metrics = new AppMetrics();
  const { wallet } = await seedWalletWithBet(url);
  await owner.query(
    "alter table wallets disable trigger trg_wallets_match_ledger",
  );
  await owner.query("update wallets set balance = 88.50 where id = $1", [
    wallet.id,
  ]);
  const reconcile = new ReconcileWallet(db, metrics);
  const first = await reconcile.execute(wallet.id);
  expect(first).toMatchObject({
    consistent: false,
    storedBalance: { amount: "88.50" },
    calculatedBalance: { amount: "90.00" },
    difference: { amount: "-1.50" },
    checkedEntries: 2,
  });
  await reconcile.execute(wallet.id);
  expect(
    await metrics.reconciliationMismatches
      .get()
      .then((m) => m.values[0]?.value),
  ).toBe(2);
  const logged = mine(wallet.id);
  expect(logged.map((l) => [l.level, l.event])).toEqual([
    ["error", "reconciliation_mismatch"],
    ["error", "reconciliation_mismatch"],
  ]);
  expect(logged[0]!.rules).toEqual([
    "balance-equals-ledger-sum",
    "balance-equals-last-entry",
  ]);
});

test("an unknown wallet is undefined, and counts and logs nothing", async () => {
  const { db } = await appDb();
  const metrics = new AppMetrics();
  expect(
    await new ReconcileWallet(db, metrics).execute(uuid()),
  ).toBeUndefined();
  expect(
    await metrics.reconciliationMismatches
      .get()
      .then((m) => m.values[0]?.value ?? 0),
  ).toBe(0);
});
