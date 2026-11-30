// Migration 0001: wallets and wager transactions (DESIGN 6.5). One test per rule, in raw SQL, so a rule that is only in the application cannot pass.
import { expect } from "bun:test";
import { needs } from "../../support/caps";
import { uuid } from "../../support/builders";
import { expectSqlError, useSchemaDb } from "./_db";
import {
  claimTransaction,
  insertTransaction,
  insertWallet,
  processed,
  rejected,
  rolledBack,
  transactionRow,
  waiting,
  withClient,
  type TransactionRow,
} from "./_rows";

const schema = useSchemaDb();

// ---------------------------------------------------------------------------------------------------------------------------- wallets

for (const [name, balance] of [
  ["below zero", "-0.01"],
  ["NaN", "NaN"],
] as const) {
  needs("schema")(`wallet: a balance ${name} is refused`, async () => {
    const { owner } = await schema();
    await expectSqlError(insertWallet(owner, { balance }), {
      code: "23514",
      constraint: "ck_wallet_balance",
    });
  });
}

needs("schema")(
  "wallet: a balance above numeric(20,2) is refused by the type, and the largest one is accepted",
  async () => {
    const { owner, url } = await schema();
    await expectSqlError(
      insertWallet(owner, { balance: "1000000000000000000.00" }),
      { code: "22003" },
    ); // 10^18: one digit too many for (20,2)
    await rolledBack(url, async (client) => {
      await client.query(
        "insert into wallets (id, player_id, currency, balance, version) values ($1, $2, $3, $4, 1)",
        [uuid(), uuid(), "BRL", "999999999999999999.99"],
      );
    });
  },
);

needs("schema")("wallet: the version starts at 1", async () => {
  const { owner } = await schema();
  await expectSqlError(insertWallet(owner, { version: 0 }), {
    code: "23514",
    constraint: "ck_wallet_version",
  });
});

for (const currency of ["brl", "BRLL", "BR", ""]) {
  needs("schema")(
    `wallet: the currency "${currency}" is not three capital letters`,
    async () => {
      const { owner } = await schema();
      await expectSqlError(insertWallet(owner, { currency }), {
        code: "23514",
        constraint: "ck_wallet_currency",
      });
    },
  );
}

needs("schema")("wallet: one per player and currency", async () => {
  const { owner } = await schema();
  const first = await insertWallet(owner);
  await expectSqlError(insertWallet(owner, { playerId: first.playerId }), {
    code: "23505",
    constraint: "uq_wallet_player_currency",
  });
  await insertWallet(owner, { playerId: first.playerId, currency: "USD" }); // the same player in another currency is another wallet
});

// ------------------------------------------------------------------------------------------------------------------------ uniqueness

needs("schema")(
  "idempotency: the same key twice under one provider is refused, under two providers it is two transactions",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const first = await insertTransaction(owner, transactionRow(w.id));
    await expectSqlError(
      insertTransaction(
        owner,
        transactionRow(w.id, { idempotencyKey: first.idempotencyKey }),
      ),
      { code: "23505", constraint: "uq_tx_provider_key" },
    );
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        idempotencyKey: first.idempotencyKey,
        providerId: "provider-b",
      }),
    );
  },
);

needs("schema")(
  "idempotency: the same external id under one provider is refused even under another key",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const first = await insertTransaction(owner, transactionRow(w.id));
    await expectSqlError(
      insertTransaction(
        owner,
        transactionRow(w.id, {
          externalTransactionId: first.externalTransactionId,
        }),
      ),
      { code: "23505", constraint: "uq_tx_provider_external" },
    );
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        externalTransactionId: first.externalTransactionId,
        providerId: "provider-b",
      }),
    );
  },
);

needs("schema")(
  "claim: insert ... on conflict do nothing, with no target, answers for both uniques and for neither",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const first = transactionRow(w.id);
    expect(await claimTransaction(owner, first)).toBe(true);
    expect(
      await claimTransaction(
        owner,
        transactionRow(w.id, { idempotencyKey: first.idempotencyKey }),
      ),
    ).toBe(false); // the key is taken
    expect(
      await claimTransaction(
        owner,
        transactionRow(w.id, {
          externalTransactionId: first.externalTransactionId,
        }),
      ),
    ).toBe(false); // the external id is taken
    expect(await claimTransaction(owner, transactionRow(w.id))).toBe(true);
  },
);

// ------------------------------------------------------------------------------------------------------------------ one column at a time

const refused: [string, Partial<TransactionRow>, string][] = [
  ["a BET of 0.00", { amount: "0.00" }, "ck_tx_amount"],
  ["a NaN amount", { amount: "NaN" }, "ck_tx_amount"],
  ["a negative amount", { amount: "-1.00" }, "ck_tx_amount"],
  ["a kind that does not exist", { kind: "TRANSFER" }, "ck_tx_kind"],
  ["a status that does not exist", { status: "DONE" }, "ck_tx_status"],
  ["a currency in lower case", { currency: "brl" }, "ck_tx_currency"],
  [
    "a payload hash without the version prefix",
    { payloadHash: "a".repeat(64) },
    "ck_tx_payload_hash",
  ],
  [
    "a payload hash with capital letters",
    { payloadHash: `v1:${"A".repeat(64)}` },
    "ck_tx_payload_hash",
  ],
  ["an empty provider id", { providerId: "" }, "ck_tx_provider_id"],
  [
    "a provider id of 65 characters",
    { providerId: "p".repeat(65) },
    "ck_tx_provider_id",
  ],
  [
    "an external id of 129 characters",
    { externalTransactionId: "e".repeat(129) },
    "ck_tx_external_id",
  ],
  [
    "an idempotency key of 256 characters",
    { idempotencyKey: "k".repeat(256) },
    "ck_tx_idempotency_key",
  ],
  ["an empty round id", { roundId: "" }, "ck_tx_round_id"],
  ["a game id of 65 characters", { gameId: "g".repeat(65) }, "ck_tx_game_id"],
  ["a negative number of attempts", { attempts: -1 }, "ck_tx_attempts"],
  [
    "a PROCESSED transaction without processed_at",
    { ...processed(), processedAt: null },
    "ck_tx_terminal_processed_at",
  ],
  [
    "a REJECTED transaction without a failure code",
    { ...rejected(), failureCode: null },
    "ck_tx_failure_code",
  ],
  [
    "a PENDING transaction that carries a failure code",
    { failureCode: "INSUFFICIENT_FUNDS" },
    "ck_tx_failure_code",
  ],
  [
    "a PROCESSED transaction without the balance it observed",
    { ...processed(), resultBalanceAmount: null },
    "ck_tx_result_balance",
  ],
  [
    "a REJECTED transaction without the currency of the balance it observed",
    { ...rejected(), resultBalanceCurrency: null },
    "ck_tx_result_balance",
  ],
  [
    "a REFUND without the external id of its reference",
    { kind: "REFUND" },
    "ck_tx_reference_required",
  ],
  [
    "a PENDING_REFERENCE transaction without expires_at",
    {
      kind: "REFUND",
      referenceExternalTransactionId: "bet-1",
      ...waiting(),
      expiresAt: null,
    },
    "ck_tx_pending_schedule",
  ],
  [
    "a PENDING_REFERENCE transaction without next_attempt_at",
    {
      kind: "REFUND",
      referenceExternalTransactionId: "bet-1",
      ...waiting(),
      nextAttemptAt: null,
    },
    "ck_tx_pending_schedule",
  ],
  [
    "a PROCESSED REFUND that has no resolved reference (the hole of the partial index)",
    { kind: "REFUND", referenceExternalTransactionId: "bet-1", ...processed() },
    "ck_tx_reference_resolved",
  ],
  [
    "a PROCESSED ROLLBACK that has no resolved reference",
    {
      kind: "ROLLBACK",
      referenceExternalTransactionId: "bet-1",
      ...processed(),
    },
    "ck_tx_reference_resolved",
  ],
];
for (const [name, overrides, constraint] of refused) {
  needs("schema")(
    `transaction: ${name} is refused by ${constraint}`,
    async () => {
      const { owner } = await schema();
      const w = await insertWallet(owner);
      await expectSqlError(
        insertTransaction(owner, transactionRow(w.id, overrides)),
        { code: "23514", constraint },
      );
    },
  );
}

needs("schema")("transaction: amount: zero only for LOSS", async () => {
  const { owner } = await schema();
  const w = await insertWallet(owner);
  await expectSqlError(
    insertTransaction(
      owner,
      transactionRow(w.id, { kind: "BET", amount: "0.00" }),
    ),
    { code: "23514", constraint: "ck_tx_amount" },
  );
  await insertTransaction(
    owner,
    transactionRow(w.id, { kind: "LOSS", amount: "0.00", ...processed() }),
  ); // a LOSS carries the bet as information and moves nothing
});

needs("schema")(
  "transaction: the happy shapes of each status are accepted",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const bet = await insertTransaction(
      owner,
      transactionRow(w.id, processed()),
    );
    await insertTransaction(owner, transactionRow(w.id, rejected())); // a rejection carries its code and the balance it saw
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        status: "FAILED",
        failureCode: "INTERNAL_INVARIANT_VIOLATION",
        processedAt: new Date().toISOString(),
      }),
    );
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        kind: "REFUND",
        referenceExternalTransactionId: "bet-1",
        ...waiting(),
      }),
    );
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
        referenceTransactionId: bet.id,
        ...processed(),
      }),
    );
  },
);

needs("schema")(
  "transaction: a transaction in another currency than its wallet is accepted (CURRENCY_MISMATCH is persisted and replayed)",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner, { currency: "BRL" });
    await insertTransaction(
      owner,
      transactionRow(w.id, {
        currency: "USD",
        ...rejected("CURRENCY_MISMATCH"),
        resultBalanceAmount: "0.00",
        resultBalanceCurrency: "BRL",
      }),
    );
  },
);

needs("schema")(
  "transaction: a reference must point at a transaction that exists",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    await expectSqlError(
      insertTransaction(
        owner,
        transactionRow(w.id, {
          kind: "REFUND",
          referenceExternalTransactionId: "x",
          referenceTransactionId: uuid(),
        }),
      ),
      { code: "23503", constraint: "fk_tx_reference" },
    );
    await expectSqlError(insertTransaction(owner, transactionRow(uuid())), {
      code: "23503",
      constraint: "fk_tx_wallet",
    });
  },
);

needs("schema")(
  "transaction: a NUL byte is refused by the database (the edge must answer 400 before it gets here)",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    await expectSqlError(
      insertTransaction(
        owner,
        transactionRow(w.id, { providerId: "a\u0000b" }),
      ),
      { code: "22021" },
    );
  },
);

// -------------------------------------------------------------------------------------------------------------- one reversal per reference

async function aBet() {
  const { owner, url } = await schema();
  const w = await insertWallet(owner);
  const bet = await insertTransaction(owner, transactionRow(w.id, processed()));
  const reversal = (
    kind: "REFUND" | "ROLLBACK",
    of: TransactionRow,
    extra: Partial<TransactionRow> = {},
  ) =>
    transactionRow(w.id, {
      kind,
      referenceExternalTransactionId: of.externalTransactionId,
      referenceTransactionId: of.id,
      ...extra,
    });
  return { owner, url, w, bet, reversal };
}

for (const [first, second] of [
  ["REFUND", "ROLLBACK"],
  ["ROLLBACK", "REFUND"],
  ["REFUND", "REFUND"],
  ["ROLLBACK", "ROLLBACK"],
] as const) {
  needs("schema")(
    `reversal: ${first} then ${second} of one BET, both PROCESSED, is refused by uq_tx_single_reversal`,
    async () => {
      const { owner, bet, reversal } = await aBet();
      await insertTransaction(owner, reversal(first, bet, processed()));
      await expectSqlError(
        insertTransaction(owner, reversal(second, bet, processed())),
        { code: "23505", constraint: "uq_tx_single_reversal" },
      );
    },
  );
}

needs("schema")(
  "reversal: the clash also comes on the UPDATE to PROCESSED, which is where the service will meet it",
  async () => {
    const { owner, bet, reversal } = await aBet();
    const a = await insertTransaction(owner, reversal("REFUND", bet));
    const b = await insertTransaction(owner, reversal("ROLLBACK", bet)); // both claimed as PENDING: the claim does not collide
    await owner.query(
      `update wager_transactions set status = 'PROCESSED', processed_at = now(), result_balance_amount = '100.00', result_balance_currency = 'BRL' where id = $1`,
      [a.id],
    );
    await expectSqlError(
      owner.query(
        `update wager_transactions set status = 'PROCESSED', processed_at = now(), result_balance_amount = '100.00', result_balance_currency = 'BRL' where id = $1`,
        [b.id],
      ),
      { code: "23505", constraint: "uq_tx_single_reversal" },
    );
  },
);

needs("schema")(
  "reversal: a ROLLBACK of a REFUND is a different reference and passes",
  async () => {
    const { owner, bet, reversal } = await aBet();
    const refund = await insertTransaction(
      owner,
      reversal("REFUND", bet, processed()),
    );
    await insertTransaction(owner, reversal("ROLLBACK", refund, processed()));
  },
);

needs("schema")(
  "reversal: a REJECTED reversal does not take the place",
  async () => {
    const { owner, bet, reversal } = await aBet();
    await insertTransaction(
      owner,
      reversal("REFUND", bet, rejected("AMOUNT_MISMATCH")),
    );
    await insertTransaction(owner, reversal("REFUND", bet, processed()));
  },
);

needs("schema")(
  "reversal: several WIN may reference one BET, the index does not reach them",
  async () => {
    const { owner, w, bet } = await aBet();
    for (let i = 0; i < 2; i++) {
      await insertTransaction(
        owner,
        transactionRow(w.id, {
          kind: "WIN",
          referenceExternalTransactionId: bet.externalTransactionId,
          referenceTransactionId: bet.id,
          ...processed(),
        }),
      );
    }
  },
);

// ---------------------------------------------------------------------------------------------------------------------------- guards

const touch = (
  sql: { query: (t: string, p?: unknown[]) => Promise<unknown[]> },
  id: string,
  set: string,
  params: unknown[] = [],
) =>
  sql.query(`update wager_transactions set ${set} where id = $1`, [
    id,
    ...params,
  ]);

needs("schema")(
  "guard: a PROCESSED transaction cannot be updated at all",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const done = await insertTransaction(
      owner,
      transactionRow(w.id, processed()),
    );
    await expectSqlError(touch(owner, done.id, "attempts = 1"), {
      code: "23001",
      constraint: "wager_transactions_terminal_state",
    });
    for (const final of [
      rejected(),
      {
        status: "FAILED",
        failureCode: "INTERNAL_INVARIANT_VIOLATION",
        processedAt: new Date().toISOString(),
      },
    ]) {
      const t = await insertTransaction(owner, transactionRow(w.id, final));
      await expectSqlError(touch(owner, t.id, "attempts = 1"), {
        code: "23001",
        constraint: "wager_transactions_terminal_state",
      });
    }
  },
);

needs("schema")(
  "guard: what identifies a transaction cannot change while it is still pending",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const t = await insertTransaction(owner, transactionRow(w.id));
    const other = await insertWallet(owner);
    for (const [set, param] of [
      ["amount = $2", "99.00"],
      ["payload_hash = $2", `v1:${"b".repeat(64)}`],
      ["kind = $2", "WIN"],
      ["idempotency_key = $2", "another"],
      ["wallet_id = $2", other.id],
      ["round_id = $2", "round-2"],
    ] as const) {
      await expectSqlError(touch(owner, t.id, set, [param]), {
        code: "23001",
        constraint: "wager_transactions_identity_immutable",
      });
    }
  },
);

needs("schema")(
  "guard: PENDING goes to PENDING_REFERENCE and on to PROCESSED, and the schedule columns move freely",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const bet = await insertTransaction(
      owner,
      transactionRow(w.id, processed()),
    );
    const refund = await insertTransaction(
      owner,
      transactionRow(w.id, {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );
    await touch(
      owner,
      refund.id,
      `status = 'PENDING_REFERENCE', expires_at = now() + interval '1 hour', next_attempt_at = now()`,
    );
    await touch(
      owner,
      refund.id,
      `attempts = attempts + 1, next_attempt_at = now() + interval '30 seconds'`,
    );
    await touch(owner, refund.id, `reference_transaction_id = $2`, [bet.id]); // set once, from NULL
    await touch(
      owner,
      refund.id,
      `status = 'PROCESSED', processed_at = now(), result_balance_amount = '100.00', result_balance_currency = 'BRL'`,
    );
  },
);

needs("schema")(
  "guard: a transaction never goes back to PENDING, and a reference once set does not change",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const bet = await insertTransaction(
      owner,
      transactionRow(w.id, processed()),
    );
    const other = await insertTransaction(
      owner,
      transactionRow(w.id, processed()),
    );
    const waiting1 = await insertTransaction(
      owner,
      transactionRow(w.id, {
        kind: "REFUND",
        referenceExternalTransactionId: "x",
        referenceTransactionId: bet.id,
        ...waiting(),
      }),
    );
    await expectSqlError(touch(owner, waiting1.id, `status = 'PENDING'`), {
      code: "23001",
      constraint: "wager_transactions_invalid_transition",
    });
    await expectSqlError(
      touch(owner, waiting1.id, "reference_transaction_id = $2", [other.id]),
      { code: "23001", constraint: "wager_transactions_identity_immutable" },
    );
  },
);

needs("schema")(
  "guard: transactions are never deleted, and truncate is refused whether or not it cascades",
  async () => {
    const { owner } = await schema();
    const w = await insertWallet(owner);
    const t = await insertTransaction(owner, transactionRow(w.id));
    await expectSqlError(
      owner.query("delete from wager_transactions where id = $1", [t.id]),
      { code: "23001", constraint: "wager_transactions_append_only" },
    );
    // referenced by the foreign key of the ledger, a plain TRUNCATE is refused by PostgreSQL itself before any trigger runs
    await expectSqlError(owner.query("truncate wager_transactions"), {
      code: "0A000",
    });
    // with CASCADE the triggers are what stops it: the one of the transactions or the one of the ledger, whichever is reached first
    for (const statement of [
      "truncate wager_transactions cascade",
      "truncate wallets cascade",
    ]) {
      const error = await owner.query(statement).then(
        () => undefined,
        (e: { code?: string; constraint?: string }) => e,
      );
      expect(error?.code).toBe("23001");
      expect([
        "wager_transactions_append_only",
        "wallet_ledger_entries_append_only",
      ]).toContain(error?.constraint ?? "");
    }
    expect(
      await owner.query("select id from wager_transactions where id = $1", [
        t.id,
      ]),
    ).toHaveLength(1);
  },
);

needs("schema")(
  "guard: the claim row of the service (PENDING, then one update to its final state) goes through every check",
  async () => {
    const { url } = await schema();
    const { owner } = await schema();
    const w = await insertWallet(owner);
    await withClient(url, async (client) => {
      await client.query("begin");
      const row = transactionRow(w.id);
      await client.query(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, status)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING') on conflict do nothing returning id`,
        [
          row.id,
          row.providerId,
          row.externalTransactionId,
          row.idempotencyKey,
          row.payloadHash,
          row.walletId,
          row.playerId,
          row.roundId,
          row.gameId,
          row.kind,
          row.amount,
          row.currency,
        ],
      );
      await client.query(
        `update wager_transactions set status = 'REJECTED', failure_code = 'INSUFFICIENT_FUNDS', processed_at = now(), result_balance_amount = '0.00', result_balance_currency = 'BRL' where id = $1`,
        [row.id],
      );
      await client.query("commit");
    });
  },
);
