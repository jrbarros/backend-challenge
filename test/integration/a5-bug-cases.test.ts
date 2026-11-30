// A-5: ten bugs that a solution of this kind is prone to and that a test of the final balance alone does not see (TEST-DESIGN section 8). Each has a test with its id in the
// title. Where nothing covered the case it is written here; where an earlier test already does, the test here is a pointer: it reads the file
// of that test and fails if the test is renamed away or deleted, so the case cannot lose its guard in silence.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { AppMetrics } from "../../src/modules/observability/metrics";
import { parseSubmit } from "../../src/modules/wagering/http/wagering.schemas";
import type { TransactionRepository } from "../../src/modules/wagering/infrastructure/transaction.repository";
import { money, uuid, wagerBody, wagerMessage } from "../support/builders";
import { needs } from "../support/caps";
import {
  entries,
  eventsForTransaction,
  inboxRows,
} from "../support/db-queries";
import { assertWalletConsistent } from "../support/invariants";
import { pollUntil } from "../support/poll";
import {
  queueDepth,
  sendWagerMessage,
  waitForEmptyQueue,
} from "../support/sqs-harness";
import { bet, openWallet, useSuite } from "../concurrency/_setup";
import { CTX, useWorkerHarness } from "./worker/_harness";

const ROOT = new URL("../..", import.meta.url).pathname;
const { app, repos, build, wallet, command, balanceOf } = useWorkerHarness();
const suite = useSuite({ instances: 1 });

// [the case, what it is, the file of the test that guards it, a part of that test's title]
const GUARDED: [string, string, string, string][] = [
  [
    "A-5.1",
    "a transaction is reversed once, whatever the kind of the second reversal",
    "test/concurrency/c7-reference-first.spec.ts",
    "C-7 REFUND and ROLLBACK of the same BET in parallel: exactly one PROCESSED",
  ],
  [
    "A-5.4",
    "the events of a wallet leave in the order they were committed",
    "test/integration/outbox/publisher.test.ts",
    "I-4.5: three wallets of thirty events, written interleaved and published by two publishers",
  ],
  [
    "A-5.5",
    "a slow broker holds no connection of the database",
    "test/integration/outbox/hung-sqs.test.ts",
    "with SQS hung, 30 BETs are 201 and fast, no connection stays idle in transaction",
  ],
  [
    "A-5.6",
    "a pending transaction has a worker that runs by itself",
    "test/integration/worker/worker.test.ts",
    "I-8.1 a pending REFUND is resolved by the schedule alone",
  ],
  [
    "A-5.7",
    "the outbox goes all the way to the queue",
    "test/concurrency/c6-two-publishers.spec.ts",
    "C-6 two publishers on one outbox lose nothing and keep per-wallet order",
  ],
  [
    "A-5.8",
    "failures that run out go to the dead letters, and nothing is stored as FAILED for them",
    "test/integration/consumer/retry-dlq.inproc.ts",
    "I-5.3: at the limit of failures the message goes to the dead letters as TRANSIENT_EXHAUSTED, with no FAILED row",
  ],
  [
    "A-5.10",
    "a LOSS that carries an amount is accepted and moves nothing",
    "test/integration/app/process-wager.test.ts",
    "WIN credits; LOSS moves nothing, writes no entry and leaves the version",
  ],
];
for (const [id, what, file, title] of GUARDED) {
  test(`${id} ${what}: guarded by ${file}`, () => {
    // the title opens a string of that file: which quote, and on which line, is the formatter's business
    const source = readFileSync(`${ROOT}${file}`, "utf8");
    const found = [`"${title}`, `'${title}`].some((opening) =>
      source.includes(opening),
    );
    expect({ file, title, found }).toEqual({ file, title, found: true });
  });
}

needs("schema")(
  "A-5.2 the same idempotency key and the same external id under two providers are two transactions with two effects",
  async () => {
    const { owner } = await app();
    const useCase = await build();
    const w = await wallet("100.00");
    const shared = uuid();
    const from = (providerId: string) =>
      parseSubmit(
        wagerBody({
          wallet: w,
          kind: "BET",
          amount: "10.00",
          externalId: `ext-${shared}`,
          providerId,
        }),
        `key-${shared}`,
      );
    const a = await useCase.execute(from("provider-a"), CTX);
    const b = await useCase.execute(from("provider-b"), CTX);
    expect([
      a.status,
      a.idempotentReplay,
      b.status,
      b.idempotentReplay,
    ]).toEqual(["PROCESSED", false, "PROCESSED", false]);
    expect(b.transactionId).not.toBe(a.transactionId);
    expect(await balanceOf(w.id)).toBe("80.00");
    expect(await entries(owner, w.id, "DEBIT")).toHaveLength(2);
    await assertWalletConsistent(owner, w.id);
  },
);

needs("consumer", "outbox")(
  "A-5.3 a business rejection that came through the queue leaves its trace and is acknowledged: the REJECTED row, its event, the inbox row, and no message left anywhere",
  async () => {
    const { apis, sql, queues } = await suite();
    const w = await openWallet(apis[0]!, "10.00");
    const body = bet(w, "50.00", `a53-${uuid()}`);
    const message = wagerMessage(body);
    await sendWagerMessage(queues, message);
    const stored = await pollUntil(
      async () =>
        (
          await sql.query<{ id: string; status: string; failure_code: string }>(
            "select id, status, failure_code from wager_transactions where provider_id = $1 and external_transaction_id = $2",
            [body.providerId, body.externalTransactionId],
          )
        )[0],
      {
        timeoutMs: 15_000,
        intervalMs: 100,
        description: "the command to be applied",
      },
    );
    expect([stored.status, stored.failure_code]).toEqual([
      "REJECTED",
      "INSUFFICIENT_FUNDS",
    ]);
    expect(
      await eventsForTransaction(sql, "WagerTransactionRejected", stored.id),
    ).toHaveLength(1);
    expect(await inboxRows(sql, message.messageId)).toHaveLength(1);
    expect(await entries(sql, w.id)).toHaveLength(1); // the opening credit: a rejection moves nothing
    await waitForEmptyQueue(queues.commands); // acknowledged: it is not waiting to be delivered again
    expect((await queueDepth(queues.dlq)).visible).toBe(0);
    expect((await apis[0]!.getWallet(w.id)).balance).toEqual(money("10.00"));
  },
  60_000,
);

needs("schema")(
  "A-5.9 a reversal that the rule let through and the single-reversal index refused is run once more and answers ALREADY_REVERSED: counted once, and never a 500",
  async () => {
    const { owner } = await app();
    const metrics = new AppMetrics();
    // The read the rule decides on lies the first time: it says the BET was not reversed when it was. That is the bug the index is there for.
    let reads = 0;
    const lyingOnce = Object.assign(
      Object.create(repos.transactions) as TransactionRepository,
      {
        async findReference(
          ...args: Parameters<TransactionRepository["findReference"]>
        ) {
          const view = await repos.transactions.findReference(...args);
          return view && reads++ === 0 ? { ...view, reversed: false } : view;
        },
      },
    );
    const honest = await build();
    const w = await wallet("100.00");
    expect(
      (
        await honest.execute(
          command(w, "BET", "10.00", { externalId: "bet" }),
          CTX,
        )
      ).status,
    ).toBe("PROCESSED"); // 90.00
    expect(
      (
        await honest.execute(
          command(w, "REFUND", "10.00", {
            externalId: "refund",
            reference: "bet",
          }),
          CTX,
        )
      ).status,
    ).toBe("PROCESSED"); // 100.00
    const second = await (
      await build({ metrics, transactions: lyingOnce })
    ).execute(
      command(w, "ROLLBACK", "10.00", {
        externalId: "rollback",
        reference: "bet",
      }),
      CTX,
    );
    expect([
      second.status,
      second.failureCode,
      second.idempotentReplay,
    ]).toEqual(["REJECTED", "ALREADY_REVERSED", false]);
    expect(reads).toBe(2); // the attempt that met the index, and the one that ran again
    expect(await metrics.render()).toContain(
      "reversal_unique_violation_total 1",
    );
    expect(await balanceOf(w.id)).toBe("100.00");
    expect(await entries(owner, w.id, "CREDIT")).toHaveLength(2); // the opening and the one refund
    await assertWalletConsistent(owner, w.id);
  },
);

test("every case from A-5.1 to A-5.10 has a test in this file", () => {
  const titled = new Set(
    [
      ...readFileSync(import.meta.path, "utf8").matchAll(
        /["'`]A-5\.(\d+)["' ]/g,
      ),
    ].map((m) => Number(m[1])),
  );
  expect([...titled].sort((a, b) => a - b)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
  ]);
});
