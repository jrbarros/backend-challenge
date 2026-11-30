// The read endpoints (plan 4, task 8): the wallet, its ledger by cursor, a transaction by its id and by the provider's.
import { afterAll, expect } from "bun:test";
import { ApiError, type WalletView } from "../../support/api-client";
import { money, range, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import {
  type Suite,
  bootSuite,
  bet,
  openWallet,
} from "../../concurrency/_setup";

let booting: Promise<Suite> | undefined;
const suite = () => (booting ??= bootSuite({ instances: 2 }));
afterAll(async () => (await booting?.catch(() => undefined))?.stop());
const refused = async (promise: Promise<unknown>) =>
  (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as ApiError;
const code = (e: ApiError) => [
  e.status,
  (e.body as { errorCode: string }).errorCode,
];
const betsOf = async (
  api: Suite["apis"][number],
  w: WalletView,
  n: number,
  from = 0,
) => {
  const run = uuid();
  for (const i of range(n))
    expect(
      (await api.submit(bet(w, "1.00", `q-${run}-${from + i}`))).status,
    ).toBe(201);
};

needs("queries")(
  "GET /wallets/:id is the wallet of the README: id, player, balance and version",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    await apis[0]!.submit(bet(w, "25.00", `q-${uuid()}`));
    expect(await apis[1]!.getWallet(w.id)).toEqual({
      id: w.id,
      playerId: w.playerId,
      balance: money("975.00"),
      version: 2,
    });
  },
);

needs("queries")(
  "an unknown wallet is 404 WALLET_NOT_FOUND, and an id that is not a lowercase uuid is 400 in every route",
  async () => {
    const { apis } = await suite();
    const api = apis[0]!;
    expect(code(await refused(api.getWallet(uuid())))).toEqual([
      404,
      "WALLET_NOT_FOUND",
    ]);
    expect(code(await refused(api.ledger(uuid())))).toEqual([
      404,
      "WALLET_NOT_FOUND",
    ]);
    expect(code(await refused(api.getTransaction(uuid())))).toEqual([
      404,
      "TRANSACTION_NOT_FOUND",
    ]);
    for (const bad of ["nope", uuid().toUpperCase(), "123", "x".repeat(200)]) {
      for (const call of [
        () => api.getWallet(bad),
        () => api.ledger(bad),
        () => api.getTransaction(bad),
      ])
        expect(code(await refused(call()))).toEqual([400, "INVALID_PAYLOAD"]);
    }
  },
);

needs("queries")(
  "the ledger is paged by cursor, newest first, with no duplicate and no gap over 120 entries",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    await betsOf(apis[0]!, w, 119); // the opening and 119 debits: 120 entries
    const seen: number[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    do {
      const page = await apis[1]!.ledger(w.id, { cursor, limit: 50 });
      sizes.push(page.items.length);
      seen.push(
        ...page.items.map((e: { walletVersion: number }) => e.walletVersion),
      );
      cursor = page.nextCursor;
    } while (cursor);
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen).toEqual(range(120).map((i) => 120 - i)); // 120 down to 1: no duplicate, no gap
    const first = (await apis[0]!.ledger(w.id, { limit: 1 })).items[0];
    expect(first).toEqual({
      id: expect.any(String),
      transactionId: expect.any(String),
      direction: "DEBIT",
      money: money("1.00"),
      balanceBefore: money("882.00"),
      balanceAfter: money("881.00"),
      walletVersion: 120,
      createdAt: expect.any(String),
    });
  },
);

needs("queries")(
  "entries added between two pages never repeat or skip an entry of the first snapshot, and show up only on a fresh first page",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "1000.00");
    await betsOf(apis[0]!, w, 59); // 60 entries
    const page1 = await apis[0]!.ledger(w.id, { limit: 30 });
    await betsOf(apis[1]!, w, 5, 1000); // five more arrive while the client is reading
    const page2 = await apis[1]!.ledger(w.id, {
      cursor: page1.nextCursor,
      limit: 30,
    });
    expect(
      page1.items.map((e: { walletVersion: number }) => e.walletVersion),
    ).toEqual(range(30).map((i) => 60 - i)); // 60 to 31
    expect(
      page2.items.map((e: { walletVersion: number }) => e.walletVersion),
    ).toEqual(range(30).map((i) => 30 - i)); // 30 to 1, as if nothing had come
    expect(page2.nextCursor).toBeUndefined();
    expect(
      (await apis[0]!.ledger(w.id, { limit: 1 })).items[0].walletVersion,
    ).toBe(65); // a new read starts from the newest
  },
);

needs("queries")(
  "a cursor that is not the service's, or is another wallet's, is 400 INVALID_CURSOR, and a limit out of range is 400 INVALID_PAYLOAD",
  async () => {
    const { apis } = await suite();
    const [a, b] = [
      await openWallet(apis[0]!, "10.00"),
      await openWallet(apis[0]!, "10.00"),
    ];
    await betsOf(apis[0]!, a, 3);
    const real = (await apis[0]!.ledger(a.id, { limit: 1 }))
      .nextCursor as string;
    expect(real).toBeDefined();
    for (const bad of [
      "garbage",
      Buffer.from('{"v":2,"w":"x"}').toString("base64url"),
      `${real}x`,
      real.slice(0, -2),
    ])
      expect(
        code(await refused(apis[0]!.ledger(a.id, { cursor: bad }))),
      ).toEqual([400, "INVALID_CURSOR"]);
    expect(
      code(await refused(apis[0]!.ledger(b.id, { cursor: real }))),
    ).toEqual([400, "INVALID_CURSOR"]); // the cursor of wallet a, used on wallet b
    for (const limit of [0, 201, -1, 1.5])
      expect(code(await refused(apis[0]!.ledger(a.id, { limit })))).toEqual([
        400,
        "INVALID_PAYLOAD",
      ]);
    const res = await apis[0]!.submit(
      wagerBody({ wallet: a, kind: "BET", amount: "1.00" }),
    ); // keep the suite honest: the wallet still works
    expect(res.status).toBe(201);
  },
);

needs("queries")(
  "a transaction is read by its id and by the provider and the external id, with its own currency and the balance in the wallet's",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "100.00");
    const body = wagerBody({ wallet: w, kind: "BET", amount: "5.00" });
    const usd = {
      ...body,
      externalTransactionId: `usd-${uuid()}`,
      money: { amount: "5.00", currency: "USD" },
    };
    const res = await apis[0]!.submit(usd);
    expect([res.status, res.body.failureCode]).toEqual([
      422,
      "CURRENCY_MISMATCH",
    ]);
    const byId = await apis[1]!.getTransaction(res.body.transactionId);
    expect(byId).toMatchObject({
      transactionId: res.body.transactionId,
      providerId: "provider-a",
      externalTransactionId: usd.externalTransactionId,
      walletId: w.id,
      kind: "BET",
      status: "REJECTED",
      failureCode: "CURRENCY_MISMATCH",
      money: { amount: "5.00", currency: "USD" },
      balance: money("100.00"),
    });
    expect(byId.createdAt).toEqual(expect.any(String));
    expect(byId.processedAt).toEqual(expect.any(String));
    const byProvider = await fetch(
      `${apis[0]!["baseUrl" as never]}/providers/provider-a/wagering/transactions/${usd.externalTransactionId}`,
    ).then((r) => r.json());
    expect(byProvider).toEqual(byId);
  },
);

needs("queries")(
  "a transaction that waits shows its status and no balance; a provider that did not send it gets 404",
  async () => {
    const { apis } = await suite();
    const w = await openWallet(apis[0]!, "100.00");
    const refund = await apis[0]!.submit(
      wagerBody({
        wallet: w,
        kind: "REFUND",
        amount: "5.00",
        reference: `bet-${uuid()}`,
      }),
    );
    expect(refund.status).toBe(202);
    const read = await apis[0]!.getTransaction(refund.body.transactionId);
    expect([
      read.status,
      read.balance,
      read.failureCode,
      read.processedAt,
    ]).toEqual(["PENDING_REFERENCE", undefined, undefined, undefined]);
    const base = apis[0]!["baseUrl" as never] as string;
    const other = await fetch(
      `${base}/providers/provider-z/wagering/transactions/${read.externalTransactionId}`,
    );
    expect([
      other.status,
      ((await other.json()) as { errorCode: string }).errorCode,
    ]).toEqual([404, "TRANSACTION_NOT_FOUND"]);
  },
);
