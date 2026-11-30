// The proof behind DESIGN 6.3, in SQL only (A-3, the half that needs no application): why the service locks the wallet row before it inserts
// anything that refers to it. An INSERT into wager_transactions takes FOR KEY SHARE on the wallet row (the foreign key), and a FOR UPDATE
// that follows conflicts with the KEY SHARE of the other transaction doing the same: two requests on one wallet deadlock. Locking first, with
// FOR NO KEY UPDATE (which does not conflict with KEY SHARE), serialises them. The app half (the order of the statements the service
// really issues) is in plan 4.
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { useSchemaDb } from "./_db";
import {
  asSql,
  insertLedger,
  insertTransaction,
  insertWallet,
  ledgerRow,
  processed,
  seedWalletWithBet,
  transactionRow,
  withClient,
} from "./_rows";

const schema = useSchemaDb();

// All the callers wait here until the last one arrives: no sleeps, and no luck in the interleaving.
function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return () => {
    if (++arrived === parties) open();
    return gate;
  };
}

// Two transactions on one wallet: each inserts a row that refers to it, waits for the other to have done the same, then takes `lock`.
async function bothInsertThenLock(lock: string): Promise<string[]> {
  const { url, owner } = await schema();
  const w = await insertWallet(owner);
  const arrive = barrier(2);
  const attempt = () =>
    withClient(url, async (client) => {
      await client.query("begin");
      await client.query("set local deadlock_timeout = '200ms'"); // the owner may set it: it only makes the detection quick
      await insertTransaction(asSql(client), transactionRow(w.id)); // takes FOR KEY SHARE on the wallet row
      await arrive();
      try {
        await client.query(`select id from wallets where id = $1 ${lock}`, [
          w.id,
        ]);
        await client.query("commit");
        return "committed";
      } catch (error) {
        await client.query("rollback");
        return (error as { code?: string }).code ?? "error";
      }
    });
  return (await Promise.all([attempt(), attempt()])).sort();
}

needs("schema")(
  "inserting a referencing row first and then taking FOR UPDATE deadlocks: the trap the lock order avoids",
  async () => {
    expect(await bothInsertThenLock("for update")).toEqual([
      "40P01",
      "committed",
    ]);
  },
);

needs("schema")(
  "FOR NO KEY UPDATE after the insert is safe too (defence in depth if the order is ever broken)",
  async () => {
    expect(await bothInsertThenLock("for no key update")).toEqual([
      "committed",
      "committed",
    ]);
  },
);

needs("schema")(
  "locking the wallet first with FOR NO KEY UPDATE serialises 20 debits on one wallet with no deadlock and exact arithmetic",
  async () => {
    const { url, owner } = await schema();
    const { wallet } = await seedWalletWithBet(url); // 90.00 at version 2
    const debit = () =>
      withClient(url, async (client) => {
        const sql = asSql(client);
        await client.query("begin");
        // the order of the service: lock the wallet, read what it is now, then write
        const [row] = await sql.query<{ balance: string; version: number }>(
          "select balance, version from wallets where id = $1 for no key update",
          [wallet.id],
        );
        const before = Number(row!.balance);
        const version = row!.version + 1;
        const claim = transactionRow(wallet.id, {
          playerId: wallet.playerId,
          amount: "1.00",
        });
        await insertTransaction(sql, claim);
        await client.query(
          `update wager_transactions set status = 'PROCESSED', processed_at = now(), result_balance_amount = $2, result_balance_currency = 'BRL' where id = $1`,
          [claim.id, (before - 1).toFixed(2)],
        );
        await insertLedger(
          sql,
          ledgerRow(wallet.id, claim.id, {
            amount: "1.00",
            balanceBefore: before.toFixed(2),
            balanceAfter: (before - 1).toFixed(2),
            walletVersion: version,
          }),
        );
        await client.query(
          "update wallets set balance = $2, version = $3 where id = $1",
          [wallet.id, (before - 1).toFixed(2), version],
        );
        await client.query("commit");
      });
    const results = await Promise.allSettled(Array.from({ length: 20 }, debit));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const [after] = await owner.query<{ balance: string; version: number }>(
      "select balance, version from wallets where id = $1",
      [wallet.id],
    );
    expect(after).toEqual({ balance: "70.00", version: 22 });
    expect(
      await owner.query(
        "select 1 from wallet_ledger_entries where wallet_id = $1",
        [wallet.id],
      ),
    ).toHaveLength(22);
  },
);
