import { expect, test } from "bun:test";
import { duplicateBurst } from "./scenarios/duplicate-burst";
import { hotWallet } from "./scenarios/hot-wallet";
import { manyWallets } from "./scenarios/many-wallets";
import { mixed } from "./scenarios/mixed";
import { newContext, seededRng } from "./phases";
import type { LoadContext, Scenario } from "./phases";

// mulberry32 with seed 42: pinned, so a change of generator (and of every run that was told by seed) cannot pass unnoticed
const GOLDEN = [0.6011037519201636, 0.44829055899754167, 0.8524657934904099];
const defaultKey = (b: { providerId: string; externalTransactionId: string }) =>
  `${b.providerId}:${b.externalTransactionId}`;
// a context with wallets that exist only here: next() does not need a server
const offline = (count: number, seed = 7): LoadContext => {
  const ctx = newContext([], seed);
  ctx.wallets.push(
    ...Array.from({ length: count }, (_, i) => ({
      id: `w-${i}`,
      playerId: `p-${i}`,
    })),
  );
  return ctx;
};
const draw = (
  scenario: Scenario,
  ctx: LoadContext,
  n: number,
  observe = false,
) =>
  Array.from({ length: n }, () => {
    const next = scenario.next(ctx);
    if (observe)
      scenario.observe?.(
        ctx,
        {
          body: next.body,
          key: next.key ?? defaultKey(next.body),
          expectConflict: next.expectConflict ?? false,
        },
        { kind: "ok", status: 201, transactionId: crypto.randomUUID() },
      );
    return next;
  });
const share = (xs: unknown[], pick: (x: any) => boolean) =>
  xs.filter(pick).length / xs.length;

test("seededRng follows the generator it names: a known seed gives known numbers", () => {
  const rng = seededRng(42);
  expect([rng(), rng(), rng()]).toEqual(GOLDEN);
});

test("seededRng gives the same sequence for the same seed, and another for another seed", () => {
  const a = seededRng(42);
  const b = seededRng(42);
  const xs = Array.from({ length: 5 }, () => a());
  expect(Array.from({ length: 5 }, () => b())).toEqual(xs);
  expect(Array.from({ length: 5 }, seededRng(43))).not.toEqual(xs);
  for (const x of Array.from({ length: 1000 }, seededRng(1)))
    expect(x >= 0 && x < 1).toBe(true);
});

test("newContext starts empty, with a ledger of its own, and a rng that follows the seed", () => {
  const [a, b] = [newContext([], 5), newContext([], 5)];
  expect([a.wallets, [...a.initialBalances]]).toEqual([[], []]);
  expect(a.outcomes).not.toBe(b.outcomes);
  expect(a.rng()).toBe(b.rng());
});

test("many-wallets: 60% BET, 25% WIN, 10% LOSS, 5% reversal of an own, confirmed BET", () => {
  const ctx = offline(200);
  const scenario = manyWallets();
  const sent = draw(scenario, ctx, 20_000, true);
  const kinds = (k: string) => share(sent, (s) => s.body.kind === k);
  expect(kinds("BET")).toBeGreaterThan(0.57);
  expect(kinds("BET")).toBeLessThan(0.63);
  expect(kinds("WIN")).toBeGreaterThan(0.23);
  expect(kinds("WIN")).toBeLessThan(0.27);
  expect(kinds("LOSS")).toBeGreaterThan(0.08);
  expect(kinds("LOSS")).toBeLessThan(0.12);
  const reversals = sent.filter((s) => s.body.kind === "REFUND");
  expect(reversals.length / sent.length).toBeGreaterThan(0.035);
  expect(reversals.length / sent.length).toBeLessThan(0.065);
  const bets = new Map(
    sent
      .filter((s) => s.body.kind === "BET")
      .map((s) => [s.body.externalTransactionId, s.body]),
  );
  const referenced = new Set<string>();
  for (const r of reversals) {
    const original = bets.get(r.body.referenceExternalTransactionId!)!;
    expect(original).toBeDefined(); // it reverses a BET that was sent
    expect([
      r.body.walletId,
      r.body.money,
      r.body.playerId,
      r.body.roundId,
    ]).toEqual([
      original.walletId,
      original.money,
      original.playerId,
      original.roundId,
    ]);
    expect(r.refKind).toBe("BET");
    expect(referenced.has(original.externalTransactionId)).toBe(false); // once
    referenced.add(original.externalTransactionId);
  }
  expect(new Set(sent.map((s) => s.body.walletId)).size).toBeGreaterThan(190); // spread over the wallets
});

test("many-wallets does not count a BET as confirmed when it came back as an error, a business refusal or with no transaction id", () => {
  const scenario = manyWallets();
  const ctx = offline(1);
  for (let i = 0; i < 2_000; i++) {
    const { body } = scenario.next(ctx);
    const outcome = [
      { kind: "error" as const, status: 500, transactionId: "t" },
      { kind: "business" as const, status: 422, transactionId: "t" },
      { kind: "ok" as const, status: 201 },
    ][i % 3]!; // the last one has no id
    scenario.observe!(
      ctx,
      { body, key: defaultKey(body), expectConflict: false },
      outcome,
    );
  }
  expect(
    draw(scenario, ctx, 500, false).filter((s) => s.body.kind === "REFUND"),
  ).toEqual([]);
});

test("many-wallets never reverses a BET it has not seen confirmed, and falls back to a BET", () => {
  const ctx = offline(5);
  const sent = draw(manyWallets(), ctx, 2_000, false); // observe() is never called: nothing is confirmed
  expect(sent.filter((s) => s.body.kind === "REFUND")).toEqual([]);
  expect(share(sent, (s) => s.body.kind === "BET")).toBeGreaterThan(0.6);
});

test("hot-wallet: all traffic to one wallet, or 90% of it with the rest elsewhere", () => {
  const all = draw(hotWallet(), offline(1), 2_000);
  expect(new Set(all.map((s) => s.body.walletId))).toEqual(new Set(["w-0"]));
  expect(new Set(all.map((s) => s.body.kind))).toEqual(new Set(["BET", "WIN"]));
  const ctx = offline(20);
  const mostly = draw(hotWallet({ share: 0.9 }), ctx, 20_000);
  const hot = share(mostly, (s) => s.body.walletId === "w-0");
  expect(hot).toBeGreaterThan(0.88);
  expect(hot).toBeLessThan(0.92);
  expect(new Set(mostly.map((s) => s.body.walletId)).size).toBeGreaterThan(10);
  expect(
    draw(hotWallet({ share: 0 }), offline(20), 2_000).filter(
      (s) => s.body.walletId === "w-0",
    ),
  ).toEqual([]); // the rest never touches the hot one
});

test("duplicate-burst: every burst is one request sent again and again, a new one for each burst", () => {
  const sent = draw(
    duplicateBurst({ burst: 50, hotKey: false }),
    offline(20),
    175,
  );
  const keys = sent.map((s) => s.key ?? defaultKey(s.body));
  expect(new Set(keys.slice(0, 50)).size).toBe(1);
  expect(new Set(keys.slice(50, 100)).size).toBe(1);
  expect(new Set(keys.slice(100, 150)).size).toBe(1);
  expect(new Set(keys).size).toBe(4); // three full bursts and the start of a fourth
  expect(
    new Set(sent.slice(0, 50).map((s) => JSON.stringify(s.body))).size,
  ).toBe(1);
  expect(sent.every((s) => !s.expectConflict)).toBe(true);
  const bigger = draw(
    duplicateBurst({ burst: 200, hotKey: false }),
    offline(20),
    401,
  );
  expect(new Set(bigger.map((s) => s.key ?? defaultKey(s.body))).size).toBe(3);
});

test("duplicate-burst on a hot key: one request, over and over", () => {
  const sent = draw(
    duplicateBurst({ burst: 50, hotKey: true }),
    offline(1),
    500,
  );
  expect(new Set(sent.map((s) => s.key ?? defaultKey(s.body))).size).toBe(1);
  expect(new Set(sent.map((s) => JSON.stringify(s.body))).size).toBe(1);
});

test("mixed: 10% replays of something already sent, 5% the same key with another payload, the rest new", () => {
  const sent = draw(mixed(), offline(50), 20_000, true); // each answer is observed as it is drawn
  const first = new Map<string, string>(); // key -> payload of its first appearance
  let replays = 0;
  let conflicts = 0;
  let fresh = 0;
  for (const s of sent) {
    const key = s.key ?? defaultKey(s.body);
    const payload = JSON.stringify(s.body);
    if (!first.has(key)) {
      first.set(key, payload);
      fresh++;
      expect(s.expectConflict ?? false).toBe(false);
    } else if (first.get(key) === payload) {
      replays++;
      expect(s.expectConflict ?? false).toBe(false);
    } else {
      conflicts++;
      expect(s.expectConflict).toBe(true);
      const [original, changed] = [JSON.parse(first.get(key)!), s.body];
      expect({ ...changed, money: original.money }).toEqual(original); // only the amount differs
      expect(changed.money.amount).not.toBe(original.money.amount);
    }
  }
  expect(replays / sent.length).toBeGreaterThan(0.08);
  expect(replays / sent.length).toBeLessThan(0.12);
  expect(conflicts / sent.length).toBeGreaterThan(0.035);
  expect(conflicts / sent.length).toBeLessThan(0.065);
  expect(fresh / sent.length).toBeGreaterThan(0.8);
});

test("mixed starts with nothing to replay, and never replays what was not answered", () => {
  const sent = draw(mixed(), offline(5), 2_000, false); // nothing is ever observed
  const keys = sent.map((s) => s.key ?? defaultKey(s.body));
  expect(new Set(keys).size).toBe(sent.length);
  expect(sent.every((s) => !s.expectConflict)).toBe(true);
});

test("mixed does not take a request that came back as a conflict or as an error for something to replay", () => {
  const scenario = mixed();
  const ctx = offline(5);
  const body = scenario.next(ctx).body;
  scenario.observe!(
    ctx,
    { body, key: defaultKey(body), expectConflict: false },
    { kind: "error", status: 500 },
  );
  scenario.observe!(
    ctx,
    { body, key: defaultKey(body), expectConflict: false },
    { kind: "conflict", status: 409 },
  );
  scenario.observe!(
    ctx,
    { body, key: defaultKey(body), expectConflict: true },
    { kind: "ok", status: 201 },
  );
  const later = draw(scenario, ctx, 500, false);
  expect(
    later.every((s) => (s.key ?? defaultKey(s.body)) !== defaultKey(body)),
  ).toBe(true);
});
