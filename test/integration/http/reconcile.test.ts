// Reconciliation through a real instance (plan 4, task 9): one statement over a wallet and its entries, read only, and it says so, once, when a
// wallet does not add up. The damage is done as the owner of the schema, behind the guards the schema has, on a suite of its own: nothing that
// is checked when a spec ends lives there.
import { afterAll, expect } from "bun:test";
import { ApiError } from "../../support/api-client";
import { money, range, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import type { SqlClient } from "../../support/sql";
import {
  type Suite,
  bet,
  bootSuite,
  openWallet,
  refundOf,
} from "../../concurrency/_setup";

let whole: Promise<Suite> | undefined;
let damaged: Promise<Suite> | undefined;
const suite = () => (whole ??= bootSuite({ instances: 1 }));
const damageSuite = () => (damaged ??= bootSuite({ instances: 1 }));
afterAll(async () => {
  for (const booting of [whole, damaged])
    await (await booting?.catch(() => undefined))?.stop();
});
const refused = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as ApiError;

needs("reconcile", "submit")(
  "a wallet with its opening, bets and a refund adds up: the stored balance is what its entries say",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const first = bet(w, "100.00", `r-${uuid()}`);
    for (const b of [first, bet(w, "50.00", `r-${uuid()}`)])
      expect((await apis[0]!.submit(b)).status).toBe(201);
    expect((await apis[0]!.submit(refundOf(first))).status).toBe(201);
    expect(await apis[0]!.reconcile(w.id)).toEqual({
      walletId: w.id,
      storedBalance: money("950.00"),
      calculatedBalance: money("950.00"),
      difference: money("0.00"),
      consistent: true,
      checkedEntries: 4,
    });
  },
);

needs("reconcile", "submit")(
  "a wallet with no entry is at zero and adds up with zero entries; one whose first entry is at version 2 adds up too",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "0.00");
    expect(await apis[0]!.reconcile(w.id)).toEqual({
      walletId: w.id,
      storedBalance: money("0.00"),
      calculatedBalance: money("0.00"),
      difference: money("0.00"),
      consistent: true,
      checkedEntries: 0,
    });
    const win = await apis[0]!.submit(
      wagerBody({ wallet: w, kind: "WIN", amount: "10.00" }),
    );
    expect(win.status).toBe(201);
    expect(await apis[0]!.reconcile(w.id)).toEqual({
      walletId: w.id,
      storedBalance: money("10.00"),
      calculatedBalance: money("10.00"),
      difference: money("0.00"),
      consistent: true,
      checkedEntries: 1,
    });
  },
);

needs("reconcile")(
  "an unknown wallet is 404 WALLET_NOT_FOUND, and an id that is not a lowercase uuid is 400",
  async () => {
    const { apis } = await suite();
    const unknown = await refused(apis[0]!.reconcile(uuid()));
    expect([
      unknown.status,
      (unknown.body as { errorCode: string }).errorCode,
    ]).toEqual([404, "WALLET_NOT_FOUND"]);
    const bad = await refused(apis[0]!.reconcile("nope"));
    expect([bad.status, (bad.body as { errorCode: string }).errorCode]).toEqual(
      [400, "INVALID_PAYLOAD"],
    );
  },
);

needs("reconcile", "submit")(
  "reconciling changes nothing: no row, no version, no event, no timestamp moves",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "10.00");
    const state = async () =>
      (
        await sql.query(
          `select w.version, w.updated_at::text as updated, (select count(*)::int from wallet_ledger_entries where wallet_id = w.id) as entries, (select count(*)::int from outbox_messages) as events, (select count(*)::int from wager_transactions) as transactions from wallets w where w.id = $1`,
          [w.id],
        )
      )[0];
    const before = await state();
    await apis[0]!.reconcile(w.id);
    await apis[0]!.reconcile(w.id);
    expect(await state()).toEqual(before);
  },
);

needs("reconcile", "submit")(
  "thirty reconciliations while two hundred BETs run on one wallet never see a divergence that is not there",
  async () => {
    const { apis } = await suite();
    const api = apis[0]!;
    const w = await openWallet(api, "100000.00");
    const run = uuid();
    const seen: { consistent: boolean; checkedEntries: number }[] = [];
    const worker = async (id: number) => {
      for (const i of range(10))
        expect(
          (await api.submit(bet(w, "1.00", `c-${run}-${id}-${i}`))).status,
        ).toBe(201); // 20 at a time, 200 in all
    };
    const reconciling = async () => {
      for (const _ of range(30)) {
        seen.push(await api.reconcile(w.id));
        await Bun.sleep(30);
      }
    };
    await Promise.all([...range(20).map(worker), reconciling()]);
    expect(seen.filter((r) => !r.consistent)).toEqual([]);
    expect(new Set(seen.map((r) => r.checkedEntries)).size).toBeGreaterThan(1); // they did overlap with the BETs: they saw the ledger at different lengths
    expect(await api.reconcile(w.id)).toMatchObject({
      consistent: true,
      checkedEntries: 201,
      storedBalance: money("99800.00"),
      difference: money("0.00"),
    });
  },
);

// The wallet of every case: the opening and three BETs of 10.00, so the entries are v1 (0 to 100), v2 (100 to 90), v3 (90 to 80), v4 (80 to 70).
// A schema guards each thing with a rule of its own, so each case first switches off the one that stands in the way. The rules say which of
// the checks of the reconciliation must fire; the others may fire too (the checks overlap on purpose: that is why the sum is independent).
interface Damage {
  thing: string;
  rules: string[];
  numbers?: Record<string, unknown>;
  apply(sql: SqlClient, walletId: string): Promise<void>;
}
const noUpdate = (sql: SqlClient) =>
  sql.query(
    "alter table wallet_ledger_entries disable trigger trg_ledger_no_update_delete",
  );
const DAMAGES: Damage[] = [
  {
    thing: "the stored balance",
    rules: ["balance-equals-ledger-sum", "balance-equals-last-entry"],
    numbers: {
      storedBalance: money("71.00"),
      calculatedBalance: money("70.00"),
      difference: money("1.00"),
    },
    async apply(sql, id) {
      await sql.query(
        "alter table wallets disable trigger trg_wallets_match_ledger",
      );
      await sql.query("update wallets set balance = 71.00 where id = $1", [id]);
    },
  },
  {
    thing: "the balance_before of the first entry",
    rules: ["first-entry-starts-at-zero"],
    async apply(sql, id) {
      await noUpdate(sql);
      await sql.query(
        "update wallet_ledger_entries set balance_before = 5.00, balance_after = 105.00 where wallet_id = $1 and wallet_version = 1",
        [id],
      ); // still adds up inside the entry
    },
  },
  {
    thing: "the arithmetic of one entry",
    rules: ["entry-arithmetic"],
    async apply(sql, id) {
      await noUpdate(sql);
      await sql.query(
        "alter table wallet_ledger_entries drop constraint ck_ledger_arithmetic",
      );
      await sql.query(
        "update wallet_ledger_entries set balance_after = 81.00 where wallet_id = $1 and wallet_version = 3",
        [id],
      );
    },
  },
  {
    thing: "a gap in the chain",
    rules: ["version-sequence", "balance-chain"],
    async apply(sql, id) {
      await noUpdate(sql);
      await sql.query(
        "delete from wallet_ledger_entries where wallet_id = $1 and wallet_version = 3",
        [id],
      );
    },
  },
  {
    thing: "a duplicated version",
    rules: ["version-sequence"],
    async apply(sql, id) {
      await noUpdate(sql);
      await sql.query(
        "alter table wallet_ledger_entries drop constraint uq_ledger_wallet_version",
      );
      await sql.query(
        "update wallet_ledger_entries set wallet_version = 3 where wallet_id = $1 and wallet_version = 2",
        [id],
      );
    },
  },
];

const damagedWallet = async (s: Suite) => {
  const api = s.apis[0]!;
  const wallet = await api.createWallet({
    playerId: uuid(),
    initialBalance: money("100.00"),
  }); // not through openWallet: nothing checks this one when the spec ends
  for (const i of range(3))
    expect(
      (await api.submit(bet(wallet, "10.00", `d-${uuid()}-${i}`))).status,
    ).toBe(201);
  return wallet;
};
const mismatchLines = (s: Suite, walletId: string) =>
  s.cluster.instances[0]!.logs()
    .split("\n")
    .filter(
      (line) =>
        line.includes('"reconciliation_mismatch"') && line.includes(walletId),
    )
    .map(
      (line) =>
        JSON.parse(line) as {
          level: string;
          event: string;
          walletId: string;
          rules: string[];
        },
    );

for (const damage of DAMAGES) {
  needs("reconcile", "submit")(
    `a wallet whose ${damage.thing} was changed behind the schema is not consistent: 200, false, and one error line with the rule`,
    async () => {
      const s = await damageSuite();
      const wallet = await damagedWallet(s);
      await damage.apply(s.sql, wallet.id);
      const result = await s.apis[0]!.reconcile(wallet.id);
      expect(result.consistent).toBe(false);
      expect(result).toMatchObject({ walletId: wallet.id, ...damage.numbers });
      const lines = mismatchLines(s, wallet.id);
      expect(lines).toHaveLength(1); // once per run, not once per rule
      expect([lines[0]!.level, lines[0]!.event]).toEqual([
        "error",
        "reconciliation_mismatch",
      ]);
      expect(lines[0]!.rules).toEqual(expect.arrayContaining(damage.rules));
    },
  );
}

needs(
  "reconcile",
  "submit",
  "metrics",
)(
  "the mismatch counter moves by one for each reconciliation that finds a wallet that does not add up, and by none for one that does",
  async () => {
    const s = await damageSuite();
    const api = s.apis[0]!;
    const sound = await damagedWallet(s);
    const broken = await damagedWallet(s);
    await DAMAGES[0]!.apply(s.sql, broken.id);
    const before = await api.metric("reconciliation_mismatch_total");
    await api.reconcile(sound.id);
    expect(await api.metric("reconciliation_mismatch_total")).toBe(before);
    await api.reconcile(broken.id);
    await api.reconcile(broken.id);
    expect(await api.metric("reconciliation_mismatch_total")).toBe(before + 2);
  },
);
