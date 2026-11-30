// Migration 0003: at COMMIT the balance and version of a wallet equal the balance_after and wallet_version of its last ledger entry (DESIGN 6.5).
// Every test here runs in an explicit transaction on its own connection, because the error of a deferred check arrives with the COMMIT.
import { expect } from "bun:test";
import type { Client } from "pg";
import { needs } from "../../support/caps";
import { expectSqlError, useSchemaDb } from "./_db";
import {
  asSql,
  insertLedger,
  insertTransaction,
  ledgerRow,
  processed,
  seedWalletWithBet,
  transactionRow,
  walletRow,
  withClient,
  type WalletRow,
} from "./_rows";

const schema = useSchemaDb();
const WANT = { code: "23514", constraint: "wallet_matches_last_ledger_entry" };

const setWallet = (
  client: Client,
  id: string,
  balance: string,
  version: number,
) =>
  client.query("update wallets set balance = $2, version = $3 where id = $1", [
    id,
    balance,
    version,
  ]);
// A new PROCESSED BET of 10.00 with its entry at the given version: what the service adds to a wallet that sits at 90.00 and version 2.
async function addDebit(
  client: Client,
  w: WalletRow,
  entryVersion: number,
  before: string,
  after: string,
) {
  const sql = asSql(client);
  const bet = await insertTransaction(
    sql,
    transactionRow(w.id, {
      playerId: w.playerId,
      ...processed(),
      resultBalanceAmount: after,
    }),
  );
  await insertLedger(
    sql,
    ledgerRow(w.id, bet.id, {
      walletVersion: entryVersion,
      balanceBefore: before,
      balanceAfter: after,
    }),
  );
}
const state = async (id: string) =>
  (
    await (
      await schema()
    ).owner.query<{ balance: string; version: number }>(
      "select balance, version from wallets where id = $1",
      [id],
    )
  )[0]!;
const entryCount = async (id: string) =>
  Number(
    (
      await (
        await schema()
      ).owner.query<{ n: string }>(
        "select count(*) as n from wallet_ledger_entries where wallet_id = $1",
        [id],
      )
    )[0]!.n,
  );

needs("schema")(
  "a wallet opened with 1000.00 commits with its opening entry, and one opened at zero commits with none",
  async () => {
    const { url } = await schema();
    const { wallet, betEntry } = await seedWalletWithBet(url);
    expect(await state(wallet.id)).toEqual({ balance: "90.00", version: 2 });
    expect(betEntry.walletVersion).toBe(2);
    await withClient(url, async (client) => {
      const w = walletRow({ balance: "0.00", version: 1 });
      await client.query("begin");
      await client.query(
        "insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)",
        [w.id, w.playerId, w.currency, w.balance, w.version],
      );
      await client.query("commit");
    });
  },
);

for (const [name, balance, version] of [
  ["a balance with no entry behind it", "5.00", 1],
  ["a version of 2 with no entry behind it", "0.00", 2],
] as const) {
  needs("schema")(`a new wallet with ${name} fails at COMMIT`, async () => {
    const { url } = await schema();
    await withClient(url, async (client) => {
      const w = walletRow({ balance, version });
      await client.query("begin");
      await client.query(
        "insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, $5)",
        [w.id, w.playerId, w.currency, w.balance, w.version],
      );
      await expectSqlError(client.query("commit"), WANT);
    });
  });
}

needs("schema")(
  "moving the balance without an entry fails at COMMIT and leaves the old state",
  async () => {
    const { url } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    await withClient(url, async (client) => {
      await client.query("begin");
      await setWallet(client, wallet.id, "80.00", 3);
      await expectSqlError(client.query("commit"), WANT);
    });
    expect(await state(wallet.id)).toEqual({ balance: "90.00", version: 2 });
  },
);

needs("schema")(
  "an entry without the wallet moving fails at COMMIT and leaves no entry",
  async () => {
    const { url } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    await withClient(url, async (client) => {
      await client.query("begin");
      await addDebit(client, wallet, 3, "90.00", "80.00");
      await expectSqlError(client.query("commit"), WANT);
    });
    expect(await entryCount(wallet.id)).toBe(2);
    expect(await state(wallet.id)).toEqual({ balance: "90.00", version: 2 });
  },
);

for (const order of ["wallet first", "entry first"] as const) {
  needs("schema")(
    `a debit commits when the wallet and the entry move together, ${order}`,
    async () => {
      const { url } = await schema();
      const { wallet } = await seedWalletWithBet(url);
      await withClient(url, async (client) => {
        await client.query("begin");
        if (order === "wallet first")
          await setWallet(client, wallet.id, "80.00", 3);
        await addDebit(client, wallet, 3, "90.00", "80.00");
        if (order === "entry first")
          await setWallet(client, wallet.id, "80.00", 3);
        await client.query("commit");
      });
      expect(await state(wallet.id)).toEqual({ balance: "80.00", version: 3 });
      expect(await entryCount(wallet.id)).toBe(3);
    },
  );
}

for (const [name, balance, version] of [
  ["the right balance and a stale version", "80.00", 2],
  ["the right version and a wrong balance", "85.00", 3],
] as const) {
  needs("schema")(`a debit with ${name} fails at COMMIT`, async () => {
    const { url } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    await withClient(url, async (client) => {
      await client.query("begin");
      await setWallet(client, wallet.id, balance, version);
      await addDebit(client, wallet, 3, "90.00", "80.00");
      await expectSqlError(client.query("commit"), WANT);
    });
    expect(await state(wallet.id)).toEqual({ balance: "90.00", version: 2 });
  });
}

needs("schema")(
  "the check is per wallet: a consistent wallet does not cover an inconsistent one in the same transaction",
  async () => {
    const { url } = await schema();
    const [a, b] = [await seedWalletWithBet(url), await seedWalletWithBet(url)];
    await withClient(url, async (client) => {
      await client.query("begin");
      await setWallet(client, a.wallet.id, "80.00", 3);
      await addDebit(client, a.wallet, 3, "90.00", "80.00"); // wallet A is right
      await setWallet(client, b.wallet.id, "70.00", 3); // wallet B moved with nothing behind it
      await expectSqlError(client.query("commit"), WANT);
    });
    expect(await state(a.wallet.id)).toEqual({ balance: "90.00", version: 2 }); // all or nothing
  },
);
