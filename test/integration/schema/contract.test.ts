// The contract of TEST-DESIGN section 3: the tables and columns the invariant helpers and the queries of the specs read. The helpers were
// proved in plan 1 against a schema with no constraints (so they could be shown to fail on corrupted data); here they meet the real one.
import { expect } from "bun:test";
import {
  entries,
  expectedEventIds,
  pendingOutbox,
} from "../../support/db-queries";
import { needs } from "../../support/caps";
import {
  assertSystemConsistent,
  assertWalletConsistent,
} from "../../support/invariants";
import { useSchemaDb } from "./_db";
import { insertOutbox, seedWalletWithBet } from "./_rows";

const schema = useSchemaDb();

const CONTRACT: Record<string, Record<string, string>> = {
  wallets: {
    id: "uuid",
    player_id: "uuid",
    currency: "text",
    balance: "numeric",
    version: "integer",
  },
  wager_transactions: {
    id: "uuid",
    provider_id: "text",
    external_transaction_id: "text",
    idempotency_key: "text",
    wallet_id: "uuid",
    kind: "text",
    amount: "numeric",
    currency: "text",
    status: "text",
    failure_code: "text",
    reference_transaction_id: "uuid",
    result_balance_amount: "numeric",
    result_balance_currency: "text",
  },
  wallet_ledger_entries: {
    id: "uuid",
    wallet_id: "uuid",
    transaction_id: "uuid",
    direction: "text",
    amount: "numeric",
    currency: "text",
    balance_before: "numeric",
    balance_after: "numeric",
    wallet_version: "integer",
  },
  inbox_messages: {
    consumer_name: "text",
    message_id: "text",
    payload_hash: "text",
    processed_at: "timestamp with time zone",
  },
  outbox_messages: {
    id: "uuid",
    aggregate_id: "uuid",
    event_type: "text",
    payload: "jsonb",
    seq: "bigint",
    attempts: "integer",
    published_at: "timestamp with time zone",
    failed_at: "timestamp with time zone",
  },
  message_failures: {
    consumer_name: "text",
    message_id: "text",
    failures: "integer",
  },
};

needs("schema")(
  "every table and column of the contract with the tests exists with its type",
  async () => {
    const { owner } = await schema();
    for (const [table, columns] of Object.entries(CONTRACT)) {
      const found = Object.fromEntries(
        (
          await owner.query<{ column_name: string; data_type: string }>(
            `select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = $1`,
            [table],
          )
        ).map((c) => [c.column_name, c.data_type]),
      );
      expect({
        table,
        ...Object.fromEntries(Object.keys(columns).map((c) => [c, found[c]])),
      }).toEqual({ table, ...columns });
    }
  },
);

needs("schema")(
  "the invariant helpers and the queries of the specs run on the real schema and see a consistent history",
  async () => {
    const { url, owner } = await schema();
    const { wallet } = await seedWalletWithBet(url);
    await assertWalletConsistent(owner, wallet.id);
    await assertSystemConsistent(owner);
    expect(
      (await entries(owner, wallet.id)).map((e) => [
        e.direction,
        e.wallet_version,
      ]),
    ).toEqual([
      ["CREDIT", 1],
      ["DEBIT", 2],
    ]);
    expect(await entries(owner, wallet.id, "DEBIT")).toHaveLength(1);
    const event = await insertOutbox(owner);
    expect(await pendingOutbox(owner)).toBeGreaterThanOrEqual(1);
    expect(await expectedEventIds(owner)).toContain(event.id);
  },
);
