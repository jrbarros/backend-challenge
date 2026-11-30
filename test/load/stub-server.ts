// A stand-in for the app with the contract of the spec, for the tests of the load generator itself: balances in cents in memory, idempotency by
// key, 422 for a BET above the balance, reversals once, and knobs for latency, a stall at the start and a share of 500s. It is as slow or as
// fast as its options say, which is what lets the generator be checked against a distribution it knows.
import type { SqlClient } from "../support/sql";

const AMOUNT = /^\d+(\.\d{1,2})?$/;
const cents = (amount: unknown): bigint | undefined => {
  if (typeof amount !== "string" || !AMOUNT.test(amount)) return undefined;
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
};
const text = (value: bigint) =>
  `${value / 100n}.${(value % 100n).toString().padStart(2, "0")}`;

interface Wallet {
  id: string;
  playerId: string;
  currency: string;
  balance: bigint;
  version: number;
}
interface Processed {
  id: string;
  walletId: string;
  effect: bigint;
  reversed: boolean;
}
interface Stored {
  hash: string;
  status: number;
  body: Record<string, unknown>;
}
// What persist writes: the rows of TEST-DESIGN section 3, in the shape the invariants and the reconciliation read.
interface TxRow {
  id: string;
  providerId: string;
  externalId: string;
  key: string;
  walletId: string;
  kind: string;
  amount: string;
  currency: string;
  status: string;
  failureCode: string | null;
  referenceId: string | null;
  resultBalance: string | null;
}
interface EntryRow {
  id: string;
  walletId: string;
  transactionId: string;
  direction: "CREDIT" | "DEBIT";
  amount: string;
  currency: string;
  before: string;
  after: string;
  version: number;
}
interface Body {
  providerId?: string;
  externalTransactionId?: string;
  walletId?: string;
  kind?: string;
  money?: { amount?: unknown; currency?: string };
  referenceExternalTransactionId?: string;
}

export interface StubOptions {
  latencyMs?: number | (() => number);
  stallFirstMs?: number; // every request in the first N ms waits until N ms after the start
  failRate?: number; // the share of requests answered with a 500
  duplicateEffectAt?: number; // the Nth effect (a request that moves money) is applied a second time, as a transaction of its own: a system that holds together and is wrong
  lostAnswerAt?: number; // the Nth effect is applied and answered 503: a commit whose answer was lost. Sent again with its key, the request is a replay
}

export async function startStubServer(o: StubOptions = {}): Promise<{
  baseUrl: string;
  close(): Promise<void>;
  walletBalances(): Map<string, string>;
  stallFor(ms: number): void;
  persist(sql: SqlClient): Promise<void>;
}> {
  const wallets = new Map<string, Wallet>();
  const players = new Set<string>();
  const keys = new Map<string, Stored>();
  const processed = new Map<string, Processed>(); // by provider:externalTransactionId
  const transactions = new Map<string, number>(); // wager_transactions_total{status,kind}
  const counters = { replays: 0, conflicts: 0 };
  const txRows: TxRow[] = [];
  const entryRows: EntryRow[] = [];
  let effects = 0;
  let applied = 0;
  let started = performance.now();
  let holdUntil = 0; // stallFor: requests that come in before this instant wait for it

  const json = (status: number, body: unknown) =>
    Response.json(body, { status });

  // The balance moves and the ledger says so, one entry for the transaction, at the new version of the wallet.
  function applyEffect(
    wallet: Wallet,
    effect: bigint,
    transactionId: string,
  ): void {
    wallet.balance += effect;
    wallet.version++;
    entryRows.push({
      id: crypto.randomUUID(),
      walletId: wallet.id,
      transactionId,
      direction: effect > 0n ? "CREDIT" : "DEBIT",
      amount: text(effect < 0n ? -effect : effect),
      currency: wallet.currency,
      before: text(wallet.balance - effect),
      after: text(wallet.balance),
      version: wallet.version,
    });
  }

  function submit(key: string | null, raw: unknown): Response {
    if (!key) return json(400, { error: "Idempotency-Key is required" });
    const b = (typeof raw === "object" && raw !== null ? raw : {}) as Body;
    const amount = cents(b.money?.amount);
    if (
      !b.providerId ||
      !b.externalTransactionId ||
      !b.walletId ||
      !b.kind ||
      amount === undefined ||
      amount <= 0n
    )
      return json(400, { error: "not a transaction" });
    const hash = JSON.stringify([
      b.providerId,
      b.externalTransactionId,
      b.walletId,
      b.kind,
      b.money?.amount,
      b.money?.currency,
      b.referenceExternalTransactionId ?? null,
    ]);

    const stored = keys.get(key);
    if (stored) {
      if (stored.hash !== hash) {
        counters.conflicts++;
        return json(409, { error: "IDEMPOTENCY_CONFLICT" });
      }
      counters.replays++;
      return json(stored.status === 201 ? 200 : stored.status, {
        ...stored.body,
        idempotentReplay: true,
      });
    }
    const wallet = wallets.get(b.walletId);
    if (!wallet) return json(404, { error: "wallet not found" });

    const transactionId = crypto.randomUUID();
    let failureCode: string | undefined;
    let effect = 0n;
    let reference: Processed | undefined;
    if (b.money?.currency !== wallet.currency)
      failureCode = "CURRENCY_MISMATCH";
    else if (b.kind === "BET") effect = -amount;
    else if (b.kind === "WIN") effect = amount;
    else if (b.kind === "REFUND" || b.kind === "ROLLBACK") {
      reference = processed.get(
        `${b.providerId}:${b.referenceExternalTransactionId}`,
      );
      if (!reference || reference.walletId !== wallet.id)
        failureCode = "REFERENCE_NOT_FOUND";
      else if (reference.reversed) failureCode = "ALREADY_REVERSED";
      else effect = -reference.effect;
    } else if (b.kind !== "LOSS") return json(400, { error: "unknown kind" });
    if (!failureCode && wallet.balance + effect < 0n)
      failureCode = "INSUFFICIENT_FUNDS";

    let status = 201;
    let lost = false;
    let body: Record<string, unknown>;
    const row: TxRow = {
      id: transactionId,
      providerId: b.providerId,
      externalId: b.externalTransactionId,
      key,
      walletId: wallet.id,
      kind: b.kind,
      amount: text(amount),
      currency: b.money!.currency ?? wallet.currency,
      status: "REJECTED",
      failureCode: failureCode ?? null,
      referenceId: null,
      resultBalance: null,
    };
    if (failureCode) {
      status = 422;
      body = {
        transactionId,
        status: "REJECTED",
        failureCode,
        idempotentReplay: false,
      };
    } else {
      if (effect !== 0n) {
        applyEffect(wallet, effect, transactionId);
        if (
          o.duplicateEffectAt !== undefined &&
          ++effects === o.duplicateEffectAt &&
          wallet.balance + effect >= 0n
        ) {
          const again = crypto.randomUUID();
          applyEffect(wallet, effect, again);
          txRows.push({
            ...row,
            id: again,
            externalId: `${row.externalId}-again`,
            key: `${key}-again`,
            status: "PROCESSED",
            resultBalance: text(wallet.balance),
          });
        }
        lost = ++applied === o.lostAnswerAt;
      }
      if (reference) reference.reversed = true;
      processed.set(`${b.providerId}:${b.externalTransactionId}`, {
        id: transactionId,
        walletId: wallet.id,
        effect,
        reversed: false,
      });
      body = {
        transactionId,
        status: "PROCESSED",
        balance: { amount: text(wallet.balance), currency: wallet.currency },
        idempotentReplay: false,
      };
      Object.assign(row, {
        status: "PROCESSED",
        referenceId: reference?.id ?? null,
        resultBalance: text(wallet.balance),
      });
    }
    txRows.push(row);
    const label = `status="${failureCode ? "REJECTED" : "PROCESSED"}",kind="${b.kind}"`;
    transactions.set(label, (transactions.get(label) ?? 0) + 1);
    keys.set(key, { hash, status, body });
    if (lost)
      return new Response(
        JSON.stringify({
          errorCode: "DEPENDENCY_UNAVAILABLE",
          retryable: true,
        }),
        {
          status: 503,
          headers: {
            "content-type": "application/problem+json",
            "retry-after": "1",
          },
        },
      );
    return json(status, body);
  }

  function metrics(): Response {
    const lines = ["# TYPE wager_transactions_total counter"];
    for (const [labels, n] of transactions)
      lines.push(`wager_transactions_total{${labels}} ${n}`);
    lines.push(
      "# TYPE idempotent_replays_total counter",
      `idempotent_replays_total ${counters.replays}`,
      "# TYPE idempotency_conflicts_total counter",
      `idempotency_conflicts_total ${counters.conflicts}`,
    );
    for (const name of [
      "retries_total",
      "dlq_messages_total",
      "wallet_lock_timeouts_total",
      "outbox_published_total",
      "reconciliation_mismatch_total",
    ])
      lines.push(`# TYPE ${name} counter`, `${name} 0`);
    for (const name of [
      "outbox_lag_seconds",
      "outbox_pending_total",
      "circuit_breaker_open",
    ])
      lines.push(`# TYPE ${name} gauge`, `${name} 0`);
    lines.push(
      "# TYPE wallet_lock_wait_seconds histogram",
      "wallet_lock_wait_seconds_sum 0",
      "wallet_lock_wait_seconds_count 0",
    );
    return new Response(`${lines.join("\n")}\n`, {
      headers: { "content-type": "text/plain; version=0.0.4" },
    });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const wait =
        Math.max(started + (o.stallFirstMs ?? 0), holdUntil) -
        performance.now();
      if (wait > 0) await Bun.sleep(wait);
      const latency =
        typeof o.latencyMs === "function" ? o.latencyMs() : (o.latencyMs ?? 0);
      if (latency > 0) await Bun.sleep(latency);
      if (o.failRate && Math.random() < o.failRate)
        return new Response("boom", { status: 500 });

      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname.startsWith("/health/"))
        return json(200, { status: "ok" });
      if (req.method === "GET" && pathname === "/metrics") return metrics();
      if (req.method === "POST" && pathname === "/wallets") {
        const b = (await req.json().catch(() => ({}))) as {
          playerId?: string;
          initialBalance?: { amount?: unknown; currency?: string };
        };
        const balance = cents(b.initialBalance?.amount);
        if (!b.playerId || balance === undefined || !b.initialBalance?.currency)
          return json(400, { error: "not a wallet" });
        const unique = `${b.playerId}:${b.initialBalance.currency}`;
        if (players.has(unique)) return json(409, { error: "wallet exists" });
        players.add(unique);
        const wallet: Wallet = {
          id: crypto.randomUUID(),
          playerId: b.playerId,
          currency: b.initialBalance.currency,
          balance,
          version: 1,
        };
        wallets.set(wallet.id, wallet);
        if (balance > 0n) {
          // the opening: a transaction of its own and the first entry of the ledger, at version 1
          const opening = crypto.randomUUID();
          txRows.push({
            id: opening,
            providerId: "system",
            externalId: wallet.id,
            key: `opening:${wallet.id}`,
            walletId: wallet.id,
            kind: "OPENING",
            amount: text(balance),
            currency: wallet.currency,
            status: "PROCESSED",
            failureCode: null,
            referenceId: null,
            resultBalance: text(balance),
          });
          entryRows.push({
            id: crypto.randomUUID(),
            walletId: wallet.id,
            transactionId: opening,
            direction: "CREDIT",
            amount: text(balance),
            currency: wallet.currency,
            before: "0.00",
            after: text(balance),
            version: 1,
          });
        }
        return json(201, {
          id: wallet.id,
          playerId: wallet.playerId,
          balance: { amount: text(balance), currency: wallet.currency },
          version: 1,
        });
      }
      const read = /^\/wallets\/([^/]+)$/.exec(pathname);
      if (req.method === "GET" && read) {
        const wallet = wallets.get(decodeURIComponent(read[1]!));
        return wallet
          ? json(200, {
              id: wallet.id,
              playerId: wallet.playerId,
              balance: {
                amount: text(wallet.balance),
                currency: wallet.currency,
              },
              version: wallet.version,
            })
          : json(404, { error: "not found" });
      }
      if (req.method === "POST" && pathname === "/wagering/transactions")
        return submit(
          req.headers.get("idempotency-key"),
          await req.json().catch(() => undefined),
        );
      return json(404, { error: "not found" });
    },
  });
  started = performance.now(); // the stall counts from here, not from the bind

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.stop(true);
    },
    walletBalances: () =>
      new Map([...wallets.values()].map((w) => [w.id, text(w.balance)])),
    stallFor: (ms) => {
      holdUntil = performance.now() + ms;
    },
    // Everything the stub holds, as rows in a database with the fixture schema, once: for the reconciliation of a run against it.
    persist: async (sql) => {
      const chunks = <T>(rows: T[]): T[][] =>
        Array.from({ length: Math.ceil(rows.length / 5_000) }, (_, i) =>
          rows.slice(i * 5_000, (i + 1) * 5_000),
        );
      for (const rows of chunks([...wallets.values()])) {
        await sql.query(
          "insert into wallets(id, player_id, currency, balance, version) select * from unnest($1::uuid[], $2::uuid[], $3::text[], $4::numeric[], $5::int[])",
          [
            rows.map((r) => r.id),
            rows.map((r) => r.playerId),
            rows.map((r) => r.currency),
            rows.map((r) => text(r.balance)),
            rows.map((r) => r.version),
          ],
        );
      }
      for (const rows of chunks(txRows)) {
        await sql.query(
          `insert into wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status, failure_code, reference_transaction_id, result_balance_amount, result_balance_currency)
           select * from unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[], $11::uuid[], $12::numeric[], $13::text[])`,
          [
            rows.map((r) => r.id),
            rows.map((r) => r.providerId),
            rows.map((r) => r.externalId),
            rows.map((r) => r.key),
            rows.map((r) => r.walletId),
            rows.map((r) => r.kind),
            rows.map((r) => r.amount),
            rows.map((r) => r.currency),
            rows.map((r) => r.status),
            rows.map((r) => r.failureCode),
            rows.map((r) => r.referenceId),
            rows.map((r) => r.resultBalance),
            rows.map((r) => (r.resultBalance === null ? null : r.currency)),
          ],
        );
      }
      for (const rows of chunks(entryRows)) {
        await sql.query(
          `insert into wallet_ledger_entries(id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version)
           select * from unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::numeric[], $6::text[], $7::numeric[], $8::numeric[], $9::int[])`,
          [
            rows.map((r) => r.id),
            rows.map((r) => r.walletId),
            rows.map((r) => r.transactionId),
            rows.map((r) => r.direction),
            rows.map((r) => r.amount),
            rows.map((r) => r.currency),
            rows.map((r) => r.before),
            rows.map((r) => r.after),
            rows.map((r) => r.version),
          ],
        );
      }
    },
  };
}
