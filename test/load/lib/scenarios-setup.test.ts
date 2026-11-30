import { afterEach, expect, test } from "bun:test";
import { ApiClient } from "../../support/api-client";
import { startStubServer } from "../stub-server";
import { newContext } from "./phases";
import { duplicateBurst } from "./scenarios/duplicate-burst";
import { hotWallet } from "./scenarios/hot-wallet";
import { manyWallets } from "./scenarios/many-wallets";
import { mixed } from "./scenarios/mixed";

const stubs: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});
async function setUp(scenario: {
  setup(ctx: ReturnType<typeof newContext>): Promise<void>;
}) {
  const stub = await startStubServer();
  stubs.push(stub);
  const ctx = newContext(
    [new ApiClient(stub.baseUrl), new ApiClient(stub.baseUrl)],
    1,
  );
  await scenario.setup(ctx);
  return { stub, ctx };
}

test.each([
  ["many-wallets", () => manyWallets(), 200, "1000.00"],
  ["many-wallets of 30", () => manyWallets({ wallets: 30 }), 30, "1000.00"],
  ["hot-wallet", () => hotWallet(), 1, "1000000.00"],
  ["hot-wallet with 90%", () => hotWallet({ share: 0.9 }), 20, "1000000.00"],
  [
    "duplicate-burst on many keys",
    () => duplicateBurst({ burst: 50, hotKey: false }),
    20,
    "1000000.00",
  ],
  [
    "duplicate-burst on a hot key",
    () => duplicateBurst({ burst: 200, hotKey: true }),
    1,
    "1000000.00",
  ],
  ["mixed", () => mixed(), 50, "100000.00"],
])(
  "%s opens its wallets through the API and writes down what each started with",
  async (_name, make, count, balance) => {
    const { stub, ctx } = await setUp(make());
    expect(ctx.wallets).toHaveLength(count);
    expect(new Set(ctx.wallets.map((w) => w.id)).size).toBe(count);
    expect([...ctx.initialBalances]).toEqual(
      ctx.wallets.map((w) => [w.id, balance]),
    );
    expect(stub.walletBalances()).toEqual(
      new Map(ctx.wallets.map((w) => [w.id, balance])),
    ); // and they exist there
  },
);

test("the scenarios have the names the report will show", () => {
  expect([
    manyWallets().name,
    hotWallet().name,
    hotWallet({ share: 0.9 }).name,
    duplicateBurst({ burst: 50, hotKey: false }).name,
    duplicateBurst({ burst: 200, hotKey: true }).name,
    mixed().name,
  ]).toEqual([
    "many-wallets",
    "hot-wallet",
    "hot-wallet-90",
    "duplicate-burst-50",
    "duplicate-burst-200-hot-key",
    "mixed",
  ]);
});
