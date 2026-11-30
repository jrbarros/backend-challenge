// Migration 0002: the ledger (DESIGN 6.5). An entry can be added and never touched again; it carries the arithmetic of its own movement and
// the wallet, currency and amount of the transaction it belongs to; it cannot point at a wallet in another currency.
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { expectSqlError, useSchemaDb } from "./_db";
import {
  insertLedger,
  insertTransaction,
  insertWallet,
  ledgerRow,
  processed,
  seedWalletWithBet,
  transactionRow,
} from "./_rows";

const schema = useSchemaDb();

// A wallet and one more PROCESSED transaction of 10.00 that has no entry yet: the subject of a negative test (the seeded ones already have theirs).
async function aTransactionWithoutEntry(
  o: { currency?: string; amount?: string } = {},
) {
  const { owner } = await schema();
  const w = await insertWallet(owner, { currency: o.currency ?? "BRL" });
  const t = await insertTransaction(
    owner,
    transactionRow(w.id, {
      currency: o.currency ?? "BRL",
      amount: o.amount ?? "10.00",
      ...processed(),
    }),
  );
  return { owner, w, t };
}

needs("schema")(
  "ledger: the seeded history (opening credit, then a debit) is accepted",
  async () => {
    const { url, owner } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    const rows = await owner.query<{
      direction: string;
      wallet_version: number;
    }>(
      "select direction, wallet_version from wallet_ledger_entries where wallet_id = $1 order by wallet_version",
      [wallet.id],
    );
    expect(rows).toEqual([
      { direction: "CREDIT", wallet_version: 1 },
      { direction: "DEBIT", wallet_version: 2 },
    ]);
  },
);

needs("schema")(
  "ledger: an entry cannot be updated, deleted or truncated, not even by the owner",
  async () => {
    const { url, owner } = await schema();
    const { betEntry } = await seedWalletWithBet(url);
    await expectSqlError(
      owner.query(
        "update wallet_ledger_entries set amount = amount where id = $1",
        [betEntry.id],
      ),
      { code: "23001", constraint: "wallet_ledger_entries_append_only" },
    );
    await expectSqlError(
      owner.query("delete from wallet_ledger_entries where id = $1", [
        betEntry.id,
      ]),
      { code: "23001", constraint: "wallet_ledger_entries_append_only" },
    );
    await expectSqlError(owner.query("truncate wallet_ledger_entries"), {
      code: "23001",
      constraint: "wallet_ledger_entries_append_only",
    });
    expect(
      await owner.query("select id from wallet_ledger_entries where id = $1", [
        betEntry.id,
      ]),
    ).toHaveLength(1);
  },
);

const refused: [
  string,
  (walletId: string, transactionId: string) => ReturnType<typeof ledgerRow>,
  string,
][] = [
  [
    "a CREDIT whose balance_after is not before + amount",
    (w, t) =>
      ledgerRow(w, t, {
        direction: "CREDIT",
        balanceBefore: "100.00",
        balanceAfter: "90.00",
      }),
    "ck_ledger_arithmetic",
  ],
  [
    "a DEBIT whose balance_after is not before - amount",
    (w, t) =>
      ledgerRow(w, t, {
        direction: "DEBIT",
        balanceBefore: "100.00",
        balanceAfter: "110.00",
      }),
    "ck_ledger_arithmetic",
  ],
  [
    "a direction that is neither CREDIT nor DEBIT",
    (w, t) => ledgerRow(w, t, { direction: "OTHER" }),
    "ck_ledger_direction",
  ],
  [
    "an amount of 0.00",
    (w, t) =>
      ledgerRow(w, t, {
        amount: "0.00",
        balanceBefore: "100.00",
        balanceAfter: "100.00",
      }),
    "ck_ledger_amount",
  ],
  [
    "a balance_after below zero",
    (w, t) =>
      ledgerRow(w, t, {
        direction: "DEBIT",
        balanceBefore: "5.00",
        balanceAfter: "-5.00",
      }),
    "ck_ledger_balances",
  ],
  [
    "NaN balances (arithmetic on NaN holds, so only the guard stops them)",
    (w, t) => ledgerRow(w, t, { balanceBefore: "NaN", balanceAfter: "NaN" }),
    "ck_ledger_balances",
  ],
  [
    "a wallet version of 0",
    (w, t) => ledgerRow(w, t, { walletVersion: 0 }),
    "ck_ledger_version",
  ],
];
for (const [name, row, constraint] of refused) {
  needs("schema")(`ledger: ${name} is refused by ${constraint}`, async () => {
    const { owner, w, t } = await aTransactionWithoutEntry();
    await expectSqlError(insertLedger(owner, row(w.id, t.id)), {
      code: "23514",
      constraint,
    });
  });
}

needs("schema")(
  "ledger: one entry per wallet and transaction, one per wallet and version",
  async () => {
    const { url, owner } = await schema();
    const { wallet, bet, opening } = await seedWalletWithBet(url);
    await expectSqlError(
      insertLedger(owner, ledgerRow(wallet.id, bet.id, { walletVersion: 3 })),
      { code: "23505", constraint: "uq_ledger_wallet_transaction" },
    );
    const another = await insertTransaction(
      owner,
      transactionRow(wallet.id, { playerId: wallet.playerId, ...processed() }),
    );
    await expectSqlError(
      insertLedger(
        owner,
        ledgerRow(wallet.id, another.id, { walletVersion: 2 }),
      ),
      { code: "23505", constraint: "uq_ledger_wallet_version" },
    );
    expect(opening.id).not.toBe(bet.id);
  },
);

needs("schema")(
  "ledger: an entry in another currency than its wallet is refused",
  async () => {
    // the transaction is in USD too, so the only thing wrong is the wallet: the entry says USD and the wallet is BRL
    const { owner } = await schema();
    const w = await insertWallet(owner, { currency: "BRL" });
    const t = await insertTransaction(
      owner,
      transactionRow(w.id, { currency: "USD", ...processed() }),
    );
    await expectSqlError(
      insertLedger(owner, ledgerRow(w.id, t.id, { currency: "USD" })),
      { code: "23503", constraint: "fk_ledger_wallet_currency" },
    );
  },
);

needs("schema")(
  "ledger: an entry whose amount differs from its transaction's is refused",
  async () => {
    const { owner, w, t } = await aTransactionWithoutEntry({ amount: "10.00" });
    await expectSqlError(
      insertLedger(
        owner,
        ledgerRow(w.id, t.id, {
          amount: "5.00",
          balanceBefore: "100.00",
          balanceAfter: "95.00",
        }),
      ),
      { code: "23503", constraint: "fk_ledger_transaction" },
    );
  },
);

needs("schema")(
  "ledger: an entry whose wallet differs from its transaction's is refused",
  async () => {
    const { owner, t } = await aTransactionWithoutEntry();
    const other = await insertWallet(owner);
    await expectSqlError(insertLedger(owner, ledgerRow(other.id, t.id)), {
      code: "23503",
      constraint: "fk_ledger_transaction",
    });
  },
);

needs("schema")(
  "ledger: an entry for a transaction that does not exist is refused",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    await expectSqlError(insertLedger(owner, ledgerRow(w.id, uuid())), {
      code: "23503",
      constraint: "fk_ledger_transaction",
    });
  },
);
