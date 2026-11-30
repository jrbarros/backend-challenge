// The two write endpoints through a real instance (plan 4, task 7): the wallet and the transaction, with every status the contract names.
import { afterAll, expect } from "bun:test";
import { ApiError } from "../../support/api-client";
import { money, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import { entries } from "../../support/db-queries";
import { assertWalletConsistent } from "../../support/invariants";
import { type Suite, bootSuite, openWallet } from "../../concurrency/_setup";

let booting: Promise<Suite> | undefined;
const suite = () => (booting ??= bootSuite({ instances: 1 }));
afterAll(async () => (await booting?.catch(() => undefined))?.stop());
const refused = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as ApiError;

needs("submit")(
  "POST /wallets creates the wallet of the README: 201 with the id, the player, the balance and version 1",
  async () => {
    const { apis, sql } = await suite();
    const playerId = uuid();
    const wallet = await apis[0]!.createWallet({
      playerId,
      initialBalance: money("1000.00"),
    });
    expect(wallet).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      playerId,
      balance: { amount: "1000.00", currency: "BRL" },
      version: 1,
    });
    expect(await entries(sql, wallet.id)).toHaveLength(1); // the opening credit
  },
);

needs("submit")(
  "a wallet twice for one player and currency is 409 WALLET_ALREADY_EXISTS; a bad balance is 400 INVALID_MONEY",
  async () => {
    const { apis } = await suite();
    const playerId = uuid();
    await apis[0]!.createWallet({ playerId, initialBalance: money("1.00") });
    const twice = await refused(
      apis[0]!.createWallet({ playerId, initialBalance: money("2.00") }),
    );
    expect([
      twice.status,
      (twice.body as { errorCode: string }).errorCode,
    ]).toEqual([409, "WALLET_ALREADY_EXISTS"]);
    const bad = await refused(
      apis[0]!.createWallet({
        playerId: uuid(),
        initialBalance: { amount: "1.5", currency: "BRL" },
      }),
    );
    expect([bad.status, (bad.body as { errorCode: string }).errorCode]).toEqual(
      [400, "INVALID_MONEY"],
    );
  },
);

needs("submit")(
  "a BET of the README: 201, PROCESSED, 975.00, and the replay of it is 200 with idempotentReplay and the same transactionId",
  async () => {
    const { apis, sql } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "25.00" });
    const first = await apis[0]!.submit(body);
    expect([
      first.status,
      first.body.status,
      first.body.balance,
      first.body.idempotentReplay,
    ]).toEqual([201, "PROCESSED", money("975.00"), false]);
    const replay = await apis[0]!.submit(body);
    expect([
      replay.status,
      replay.body.transactionId,
      replay.body.balance,
      replay.body.idempotentReplay,
    ]).toEqual([200, first.body.transactionId, money("975.00"), true]);
    expect(await entries(sql, w.id, "DEBIT")).toHaveLength(1); // one debit, however many times it was sent
    await assertWalletConsistent(sql, w.id);
  },
);

needs("submit")(
  "a rejection is 422 with its code and the balance it saw, and its replay is 422 again with the same code",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "10.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "50.00" });
    const first = await apis[0]!.submit(body);
    expect([
      first.status,
      first.body.status,
      first.body.failureCode,
      first.body.balance,
      first.body.idempotentReplay,
    ]).toEqual([422, "REJECTED", "INSUFFICIENT_FUNDS", money("10.00"), false]);
    const replay = await apis[0]!.submit(body);
    expect([
      replay.status,
      replay.body.failureCode,
      replay.body.transactionId,
      replay.body.idempotentReplay,
    ]).toEqual([422, "INSUFFICIENT_FUNDS", first.body.transactionId, true]);
  },
);

needs("submit")(
  "a REFUND whose BET has not come is 202 PENDING_REFERENCE with no balance, and its replay is 202",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "100.00");
    const body = wagerBody({
      wallet: w,
      kind: "REFUND",
      amount: "10.00",
      reference: `bet-${uuid()}`,
    });
    const first = await apis[0]!.submit(body);
    expect([
      first.status,
      first.body.status,
      first.body.balance,
      first.body.idempotentReplay,
    ]).toEqual([202, "PENDING_REFERENCE", undefined, false]);
    const replay = await apis[0]!.submit(body);
    expect([
      replay.status,
      replay.body.transactionId,
      replay.body.idempotentReplay,
    ]).toEqual([202, first.body.transactionId, true]);
  },
);

needs("submit")(
  "the same key with another payload is 409 IDEMPOTENCY_CONFLICT in problem+json, retryable false",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "10.00" });
    expect((await apis[0]!.submit(body)).status).toBe(201);
    const conflict = await apis[0]!.submit(
      { ...body, money: money("11.00") },
      { key: `${body.providerId}:${body.externalTransactionId}` },
    );
    expect([
      conflict.status,
      conflict.headers.get("content-type")?.includes("problem+json"),
      conflict.body.errorCode,
      conflict.body.retryable,
    ]).toEqual([409, true, "IDEMPOTENCY_CONFLICT", false]);
  },
);

needs("submit")(
  "a wallet that does not exist is 422 WALLET_NOT_FOUND, and a missing Idempotency-Key is 400 MISSING_IDEMPOTENCY_KEY",
  async () => {
    const { apis } = await suite();
    const ghost = { id: uuid(), playerId: uuid() };
    const missing = await apis[0]!.submit(
      wagerBody({ wallet: ghost, kind: "BET", amount: "1.00" }),
    );
    expect([
      missing.status,
      missing.body.errorCode,
      missing.body.retryable,
    ]).toEqual([422, "WALLET_NOT_FOUND", false]);
    const noKey = await apis[0]!.submit(
      wagerBody({ wallet: ghost, kind: "BET", amount: "1.00" }),
      { key: null },
    );
    expect([noKey.status, noKey.body.errorCode]).toEqual([
      400,
      "MISSING_IDEMPOTENCY_KEY",
    ]);
  },
);
