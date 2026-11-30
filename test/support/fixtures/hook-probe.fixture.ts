// Run by invariants.test.ts as its own `bun test`, to see whether the preload hook checks the wallets a test registered.
// Not a *.test.ts file: a plain `bun test` must not run it. PROBE_CORRUPT=1 breaks the wallet before the test ends.
import { afterAll, beforeAll, test } from "bun:test";
import { waitForPg } from "../compose-wait";
import { registerWallet } from "../invariants";
import type { SuiteDatabase } from "../suite-database";
import { openFixtureDatabase, seedConsistentWallet } from "./ledger-seed";

let db: SuiteDatabase;
beforeAll(async () => {
  await waitForPg();
  db = await openFixtureDatabase();
});
afterAll(() => db.drop());

test("a test that registers a wallet and ends", async () => {
  const wallet = await seedConsistentWallet(db.sql);
  if (process.env.PROBE_CORRUPT === "1")
    await db.sql.query(
      "update wallets set balance = balance + 1 where id = $1",
      [wallet.walletId],
    );
  registerWallet(db.sql, wallet.walletId);
});
