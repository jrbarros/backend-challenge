// The worker of pending transactions (plan 7, task 2): what its loop does with the schedule, the leases, the wallet lock and the breaker. The
// in-process tests build the worker over the app's own database and call `runOnce`, or start the loop; the two at the end run real processes,
// for what only a process can show (a schedule with nothing to wake it, and a kill with the claim in hand).
import { afterEach, expect } from "bun:test";
import { loadConfig } from "../../../src/config/config";
import { CircuitBreaker } from "../../../src/database/circuit-breaker";
import type { ProcessWagerTransaction } from "../../../src/modules/wagering/application/process-wager-transaction";
import { PendingWorker } from "../../../src/modules/wagering/application/pending-worker";
import { RecoveryGrace } from "../../../src/modules/wagering/application/recovery-grace";
import { appUrl } from "../../support/app-role";
import { uuid } from "../../support/builders";
import { needs } from "../../support/caps";
import { entries } from "../../support/db-queries";
import { assertWalletConsistent } from "../../support/invariants";
import { pollUntil } from "../../support/poll";
import { insertPending, insertProcessedBet } from "../../support/seed";
import { holdRowLock } from "../../support/sql";
import { bet, openWallet, refundOf, useSuite } from "../../concurrency/_setup";
import { useWorkerHarness } from "./_harness";

const { app, pending, build, wallet, row, later, quiet, balanceOf } =
  useWorkerHarness();

const started: PendingWorker[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.stop()));
});

async function makeWorker(
  o: {
    env?: Record<string, string>;
    breaker?: CircuitBreaker;
    useCase?: ProcessWagerTransaction;
  } = {},
) {
  const { db, url } = await app();
  const config = loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    INSTANCE_ID: "worker-test",
    APP_ROLES: "worker",
    DATABASE_URL: appUrl(url),
    PENDING_POLL_MS: "100",
    RECOVERY_GRACE_MS: "60000",
    ...o.env,
  });
  const breaker =
    o.breaker ??
    new CircuitBreaker({
      minCooldownMs: 50,
      maxCooldownMs: 100,
      probe: async () => {},
    });
  const grace = new RecoveryGrace({
    pending,
    db,
    breaker,
    graceMs: config.timings.recoveryGraceMs,
  });
  const worker = new PendingWorker({
    config,
    db,
    pending,
    useCase: o.useCase ?? (await build()),
    breaker,
    grace,
  });
  started.push(worker);
  return worker;
}
const tag = (w: { id: string }) => w.id.slice(-8); // the external ids of a test are its wallet's: another test's rows never answer to them
const never = (w: { id: string }, name: string) => ({
  externalId: `${name}-${tag(w)}`,
  reference: `never-${name}-${tag(w)}`,
});
const GRACE = "set expires_at = greatest(";
const CLAIM = "set next_attempt_at = now() + (";
const kindOf = (sql: string): "grace" | "claim" | undefined =>
  sql.includes(GRACE) ? "grace" : sql.includes(CLAIM) ? "claim" : undefined;

needs("schema")(
  "six claimers over 100 due rows never get a row twice while its lease lives, and together get every row",
  async () => {
    const { db, owner } = await app();
    await quiet();
    const w = await wallet("100.00");
    const mine = new Set<string>();
    for (let i = 0; i < 100; i++)
      mine.add(
        (
          await insertPending(owner, w, {
            kind: "REFUND",
            amount: "1.00",
            ...never(w, `claim-${i}`),
          })
        ).transactionId,
      );
    const got: string[] = [];
    for (let round = 0; round < 10; round++) {
      const claims = await Promise.all(
        Array.from({ length: 6 }, () =>
          pending.claimDue(db, { limit: 20, leaseMs: 30_000 }),
        ),
      );
      const ids = claims.flat().map((c) => c.id);
      if (ids.length === 0) break;
      got.push(...ids);
    }
    expect(new Set(got).size).toBe(got.length);
    expect(got.length).toBe(100);
    expect(got.every((id) => mine.has(id))).toBe(true);
  },
  60_000,
);

needs("schema")(
  "a row that a worker claimed and abandoned comes back when its lease ends, and the abandoned claim can no longer resolve it",
  async () => {
    const { db, owner } = await app();
    await quiet();
    const useCase = await build();
    const w = await wallet("100.00");
    const { transactionId: id } = await insertPending(owner, w, {
      kind: "REFUND",
      amount: "5.00",
      ...never(w, "abandoned"),
    });
    const [crashed] = await pending.claimDue(db, { limit: 10, leaseMs: 300 });
    expect(crashed!.id).toBe(id);
    expect(await pending.claimDue(db, { limit: 10, leaseMs: 300 })).toEqual([]); // leased: nobody else sees it
    await Bun.sleep(400);
    const [taken] = await pending.claimDue(db, { limit: 10, leaseMs: 30_000 });
    expect(taken!.id).toBe(id);
    expect(taken!.leaseMark.getTime()).toBeGreaterThan(
      crashed!.leaseMark.getTime(),
    );
    // the first worker wakes up late: the mark it holds is not the row's any more
    expect(
      await useCase.resolvePending({
        transactionId: id,
        leaseMark: crashed!.leaseMark,
        correlationId: "late",
      }),
    ).toBe("GAVE_UP");
    expect((await row(id)).attempts).toBe(0);
    expect(
      await useCase.resolvePending({
        transactionId: id,
        leaseMark: taken!.leaseMark,
        correlationId: "second",
      }),
    ).toBe("WAITING");
    expect((await row(id)).attempts).toBe(1);
  },
);

needs("schema")(
  "two workers on one due row, its wallet busy for a moment, absent reference: one look, one attempt, nothing written but the next look",
  async () => {
    const { owner, url } = await app();
    await quiet();
    const [a, b] = [await makeWorker(), await makeWorker()];
    const w = await wallet("100.00");
    const { transactionId: id } = await insertPending(owner, w, {
      kind: "REFUND",
      amount: "5.00",
      ...never(w, "race"),
    });
    const held = await holdRowLock(url, "wallets", w.id);
    const passes = Promise.all([a.runOnce(), b.runOnce()]);
    await Bun.sleep(300);
    await held.release();
    const [ra, rb] = await passes;
    expect(ra.claimed + rb.claimed).toBe(1);
    expect(ra.waiting + rb.waiting).toBe(1);
    expect(await row(id)).toMatchObject({
      status: "PENDING_REFERENCE",
      attempts: 1,
    });
    expect(await entries(owner, w.id)).toHaveLength(1); // the opening credit and nothing else
  },
);

needs("schema")(
  "two workers on one due row whose reference finished: one effect, one ledger entry, and the balance is what the ledger says",
  async () => {
    const { owner, url } = await app();
    await quiet();
    const [a, b] = [await makeWorker(), await makeWorker()];
    const w = await wallet("100.00");
    const bets = `bet-${tag(w)}`;
    await insertProcessedBet(owner, w, { externalId: bets, amount: "10.00" }); // 90.00, and nobody woke the refund
    const { transactionId: id } = await insertPending(owner, w, {
      kind: "REFUND",
      externalId: `refund-${tag(w)}`,
      reference: bets,
      amount: "10.00",
    });
    const held = await holdRowLock(url, "wallets", w.id);
    const passes = Promise.all([a.runOnce(), b.runOnce()]);
    await Bun.sleep(300);
    await held.release();
    const [ra, rb] = await passes;
    expect(ra.processed + rb.processed).toBe(1);
    expect((await row(id)).status).toBe("PROCESSED");
    expect(await balanceOf(w.id)).toBe("100.00");
    expect(await entries(owner, w.id, "CREDIT")).toHaveLength(2); // the opening and the refund, once
    await assertWalletConsistent(owner, w.id);
  },
);

needs("schema")(
  "a busy wallet does not hold back the others: its group waits on the lock while another wallet resolves in the same pass",
  async () => {
    const { owner, url } = await app();
    await quiet();
    const worker = await makeWorker();
    const [busy, free] = [await wallet("100.00"), await wallet("100.00")];
    const ids: string[] = [];
    for (const w of [busy, free]) {
      await insertProcessedBet(owner, w, {
        externalId: `bet-${tag(w)}`,
        amount: "10.00",
      });
      ids.push(
        (
          await insertPending(owner, w, {
            kind: "REFUND",
            externalId: `refund-${tag(w)}`,
            reference: `bet-${tag(w)}`,
            amount: "10.00",
          })
        ).transactionId,
      );
    }
    const held = await holdRowLock(url, "wallets", busy.id);
    const pass = worker.runOnce();
    await pollUntil(async () => (await row(ids[1]!)).status === "PROCESSED", {
      timeoutMs: 5_000,
      description: "the free wallet to be resolved while the other is held",
    });
    expect((await row(ids[0]!)).status).toBe("PENDING_REFERENCE");
    await held.release();
    expect(await pass).toMatchObject({ claimed: 2, processed: 2 });
  },
);

// Six wallets and not one: the order in which a claim hands back its rows is the database's own business, and with one pair an unordered worker
// would get it right half of the time.
needs("schema")(
  "the pending reversals of one reference leave the oldest first, whatever the table and their next looks say: the older takes it, the newer meets ALREADY_REVERSED",
  async () => {
    const { owner } = await app();
    await quiet();
    const worker = await makeWorker();
    const pairs: { walletId: string; older: string; newer: string }[] = [];
    for (let i = 0; i < 6; i++) {
      const w = await wallet("100.00");
      const bets = `bet-${tag(w)}`;
      await insertProcessedBet(owner, w, { externalId: bets, amount: "10.00" });
      const older = await insertPending(owner, w, {
        kind: "REFUND",
        externalId: `refund-${tag(w)}`,
        reference: bets,
        amount: "10.00",
      });
      const newer = await insertPending(owner, w, {
        kind: "ROLLBACK",
        externalId: `rollback-${tag(w)}`,
        reference: bets,
        amount: "10.00",
        nextAttemptAt: new Date(Date.now() - 60_000).toISOString(),
      }); // due first by the schedule
      await later(older.transactionId, -1_000); // written again, so it is also the last of the two in the table: only its age can put it first
      pairs.push({
        walletId: w.id,
        older: older.transactionId,
        newer: newer.transactionId,
      });
    }
    expect(await worker.runOnce()).toMatchObject({
      claimed: 12,
      processed: 6,
      rejected: 6,
    });
    for (const pair of pairs) {
      expect((await row(pair.older)).status).toBe("PROCESSED");
      expect(await row(pair.newer)).toMatchObject({
        status: "REJECTED",
        failure_code: "ALREADY_REVERSED",
      });
      expect(await balanceOf(pair.walletId)).toBe("100.00");
    }
  },
);

needs("schema")(
  "a pass that loses the database stops looking: the rows it had not started keep their lease and are not tried",
  async () => {
    const { owner } = await app();
    await quiet();
    const breaker = new CircuitBreaker({
      minCooldownMs: 60_000,
      maxCooldownMs: 60_000,
      probe: async () => {},
    });
    const tried: string[] = [];
    const useCase = {
      resolvePending: async (o: { transactionId: string }) => {
        tried.push(o.transactionId);
        breaker.reportInfraFailure(); // what the database does when a statement finds it gone
        throw new Error("the database went away");
      },
    } as unknown as ProcessWagerTransaction;
    const worker = await makeWorker({ breaker, useCase });
    const w = await wallet("100.00");
    const ids: string[] = [];
    for (const name of ["a", "b", "c"])
      ids.push(
        (
          await insertPending(owner, w, {
            kind: "REFUND",
            amount: "1.00",
            ...never(w, `out-${name}`),
          })
        ).transactionId,
      );
    try {
      expect(await worker.runOnce()).toEqual({
        claimed: 3,
        processed: 0,
        rejected: 0,
        waiting: 0,
        gaveUp: 3,
      });
      expect(tried).toHaveLength(1);
      for (const id of ids)
        expect(await row(id)).toMatchObject({
          status: "PENDING_REFERENCE",
          attempts: 0,
          due: false,
        }); // leased, to come back by itself
    } finally {
      breaker.dispose();
    }
  },
);

needs("schema")(
  "at start the rows near or past their deadline get the grace and are not rejected for it, a far deadline is left alone, and it is not applied twice",
  async () => {
    const { owner, queries } = await app();
    await quiet();
    const worker = await makeWorker();
    const w = await wallet("100.00");
    const hour = 3_600_000;
    const expired = await insertPending(owner, w, {
      kind: "REFUND",
      amount: "5.00",
      expiresAt: new Date(Date.now() - hour).toISOString(),
      ...never(w, "expired"),
    }); // due, absent, late
    const far = await insertPending(owner, w, {
      kind: "REFUND",
      amount: "5.00",
      expiresAt: new Date(Date.now() + 240 * hour).toISOString(),
      nextAttemptAt: new Date(Date.now() + 24 * hour).toISOString(),
      ...never(w, "far"),
    });
    const expiryOf = async (id: string) =>
      (
        await owner.query<{ at: string }>(
          `select expires_at::text as at from wager_transactions where id = $1`,
          [id],
        )
      )[0]!.at;
    const farBefore = await expiryOf(far.transactionId);
    const graces = () => queries.filter((q) => kindOf(q) === "grace").length;
    const before = graces();
    expect(await worker.runOnce()).toMatchObject({
      claimed: 1,
      waiting: 1,
      rejected: 0,
    }); // late and absent, and yet it waits: the grace came first
    const [{ extended }] = await owner.query<{ extended: boolean }>(
      `select expires_at >= now() + interval '59 seconds' as extended from wager_transactions where id = $1`,
      [expired.transactionId],
    );
    expect(extended).toBe(true);
    expect(await expiryOf(far.transactionId)).toBe(farBefore);
    await later(expired.transactionId, -1_000);
    await worker.runOnce();
    expect(graces() - before).toBe(1); // nothing closed since the first pass
  },
);

needs("schema")(
  "with the breaker open the worker claims nothing, and when it closes the grace comes before the first claim",
  async () => {
    const { queries } = await app();
    await quiet();
    let up = true;
    const breaker = new CircuitBreaker({
      minCooldownMs: 50,
      maxCooldownMs: 100,
      probe: async () =>
        void (
          up ||
          (() => {
            throw new Error("down");
          })()
        ),
    });
    const worker = await makeWorker({ breaker });
    worker.start();
    const ofKinds = (from: number) =>
      queries.slice(from).map(kindOf).filter(Boolean);
    await pollUntil(() => ofKinds(0).length >= 2, {
      timeoutMs: 5_000,
      description: "the grace at start and the first claim",
    });
    up = false;
    breaker.reportInfraFailure();
    await Bun.sleep(300); // the pass in hand ends and the loop waits for the breaker
    const mark = queries.length;
    await Bun.sleep(500); // five polls
    expect(ofKinds(mark)).toEqual([]);
    up = true;
    await pollUntil(() => ofKinds(mark).length >= 2, {
      timeoutMs: 5_000,
      description: "the loop to run again after the breaker closed",
    });
    expect(ofKinds(mark).slice(0, 2)).toEqual(["grace", "claim"]);
  },
);

needs("schema")(
  "stop() finishes the pass in hand: the row being resolved is resolved when it returns",
  async () => {
    const { owner, url } = await app();
    await quiet();
    const worker = await makeWorker();
    const w = await wallet("100.00");
    await insertProcessedBet(owner, w, {
      externalId: `bet-${tag(w)}`,
      amount: "10.00",
    });
    const { transactionId: id } = await insertPending(owner, w, {
      kind: "REFUND",
      externalId: `refund-${tag(w)}`,
      reference: `bet-${tag(w)}`,
      amount: "10.00",
    });
    const held = await holdRowLock(url, "wallets", w.id);
    worker.start();
    await pollUntil(async () => (await row(id)).wait_ms > 10_000, {
      timeoutMs: 5_000,
      description: "the claim of the row (its lease)",
    });
    const stopped = worker.stop();
    const released = Bun.sleep(200).then(() => held.release());
    await Promise.all([stopped, released]);
    expect((await row(id)).status).toBe("PROCESSED");
  },
);

// I-8.1: the schedule alone. The BET is written by the test with no wake-up, and the only thing the test does is to look.
const scheduled = useSuite({
  instances: 1,
  rolesPerInstance: [["http", "worker"]],
  env: { PENDING_BACKOFF_BASE_MS: "500" },
});
needs("worker")(
  "I-8.1 a pending REFUND is resolved by the schedule alone, with nobody to wake it",
  async () => {
    const { apis, sql } = await scheduled();
    const api = apis[0]!;
    const w = await openWallet(api, "100.00");
    const betBody = bet(w, "10.00", `sched-${uuid()}`);
    const refund = await api.submit(refundOf(betBody));
    expect(refund.status).toBe(202);
    await insertProcessedBet(sql, w, {
      externalId: betBody.externalTransactionId,
      amount: "10.00",
      providerId: betBody.providerId,
      roundId: betBody.roundId,
    });
    await pollUntil(
      async () =>
        (await api.getTransaction(refund.body.transactionId)).status ===
        "PROCESSED",
      {
        timeoutMs: 15_000,
        intervalMs: 100,
        description: "the schedule to resolve the refund",
      },
    );
    expect((await api.getWallet(w.id)).balance).toEqual({
      amount: "100.00",
      currency: "BRL",
    });
    // I-7.1, the row that needed a worker: the request that was answered 202 is answered, sent again, with what the worker stored for it
    const replay = await api.submit(refundOf(betBody));
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({
      transactionId: refund.body.transactionId,
      status: "PROCESSED",
      balance: { amount: "100.00", currency: "BRL" },
      idempotentReplay: true,
    });
    expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2); // the opening and the refund: the replay moved nothing
    await assertWalletConsistent(sql, w.id);
  },
  60_000,
);

// I-6.1: the instance that holds the claim dies. It is waiting for the wallet lock with the row leased; it is killed; another process takes the
// row when the lease ends and resolves it.
const crash = useSuite({
  instances: 2,
  rolesPerInstance: [["http", "worker"], ["http"]],
  env: { PENDING_LEASE_MS: "2000", PENDING_BACKOFF_BASE_MS: "300" },
});
needs("worker")(
  "I-6.1 an instance killed with the claim in hand: another process resolves the row when the lease ends",
  async () => {
    const { apis, sql, db, cluster } = await crash();
    const api = apis[1]!; // the instance with no worker: it creates things and looks at them
    const w = await openWallet(api, "100.00");
    const betBody = bet(w, "10.00", `crash-${uuid()}`);
    const refund = await api.submit(refundOf(betBody));
    expect(refund.status).toBe(202);
    await insertProcessedBet(sql, w, {
      externalId: betBody.externalTransactionId,
      amount: "10.00",
      providerId: betBody.providerId,
      roundId: betBody.roundId,
    });
    const held = await holdRowLock(db.url, "wallets", w.id);
    const waiting = () =>
      sql
        .query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )
        .then(([r]) => r!.n > 0);
    await pollUntil(waiting, {
      timeoutMs: 10_000,
      description:
        "the worker to be waiting for the wallet with the row claimed",
    });
    await cluster.instances[0]!.kill("SIGKILL");
    await held.release();
    expect((await api.getTransaction(refund.body.transactionId)).status).toBe(
      "PENDING_REFERENCE",
    ); // nothing was decided by the dead one
    await cluster.instances[0]!.restart();
    await pollUntil(
      async () =>
        (await api.getTransaction(refund.body.transactionId)).status ===
        "PROCESSED",
      {
        timeoutMs: 20_000,
        intervalMs: 100,
        description: "the new process to resolve the refund after the lease",
      },
    );
    expect(await entries(sql, w.id, "CREDIT")).toHaveLength(2); // the opening and the refund, once
    await assertWalletConsistent(sql, w.id);
  },
  90_000,
);
