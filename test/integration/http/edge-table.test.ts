// I-7.7: what a hostile or careless client can send. Each row is one request, and each is a 400 with a stable errorCode in problem+json:
// never a 5xx (a NUL byte that reached Postgres would look like an outage), never a 2xx, never something stored.
import { afterAll, expect } from "bun:test";
import { money, uuid, wagerBody } from "../../support/builders";
import { needs } from "../../support/caps";
import {
  type Suite,
  bet,
  bootSuite,
  openWallet,
} from "../../concurrency/_setup";

let booting: Promise<Suite> | undefined;
const suite = () => (booting ??= bootSuite({ instances: 1 }));
afterAll(async () => (await booting?.catch(() => undefined))?.stop());

interface Answer {
  status: number;
  type: string | null;
  body: { errorCode?: string; retryable?: boolean; status?: number };
}
const answer = async (res: Response): Promise<Answer> => ({
  status: res.status,
  type: res.headers.get("content-type")?.split(";")[0] ?? null,
  body: (await res.json().catch(() => ({}))) as Answer["body"],
});
const send = async (
  s: Suite,
  o: {
    method?: string;
    path?: string;
    body?: string;
    headers?: Record<string, string>;
  },
) =>
  answer(
    await fetch(
      `${s.cluster.instances[0]!.baseUrl}${o.path ?? "/wagering/transactions"}`,
      { method: o.method ?? "POST", headers: o.headers, body: o.body },
    ),
  );
const asJson = (value: unknown, headers: Record<string, string> = {}) => ({
  body: JSON.stringify(value),
  headers: {
    "content-type": "application/json",
    "idempotency-key": `e-${uuid()}`,
    ...headers,
  },
});

interface Row {
  name: string;
  code: string;
  request(s: Suite): Promise<Answer>;
}
const wallet = (s: Suite) => openWallet(s.apis[0]!, "100.00");
const valid = async (s: Suite) =>
  wagerBody({ wallet: await wallet(s), kind: "BET", amount: "1.00" });

const ROWS: Row[] = [
  {
    name: "a NUL byte in a field of the body",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, asJson({ ...(await valid(s)), roundId: "round\u0000-1" })),
  },
  {
    name: "a NUL byte in the id of the wallet in the path",
    code: "INVALID_PAYLOAD",
    request: (s) => send(s, { method: "GET", path: "/wallets/%00" }),
  },
  {
    name: "a NUL byte in the provider of the path",
    code: "INVALID_PAYLOAD",
    request: (s) =>
      send(s, {
        method: "GET",
        path: "/providers/a%00b/wagering/transactions/x",
      }),
  },
  {
    name: "a NUL byte in the external id of the path",
    code: "INVALID_PAYLOAD",
    request: (s) =>
      send(s, {
        method: "GET",
        path: "/providers/provider-a/wagering/transactions/x%00y",
      }),
  },
  {
    name: "a control character in the Idempotency-Key",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, asJson(await valid(s), { "idempotency-key": "a\tb" })),
  },
  {
    name: "an uppercase uuid for the wallet in the body",
    code: "INVALID_PAYLOAD",
    request: async (s) => {
      const b = await valid(s);
      return send(s, asJson({ ...b, walletId: b.walletId.toUpperCase() }));
    },
  },
  {
    name: "an uppercase uuid in the path",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, {
        method: "GET",
        path: `/wallets/${(await wallet(s)).id.toUpperCase()}`,
      }),
  },
  {
    name: "an uppercase uuid in the query of the ledger",
    code: "INVALID_CURSOR",
    request: async (s) =>
      send(s, {
        method: "GET",
        path: `/wallets/${(await wallet(s)).id}/ledger?cursor=${uuid().toUpperCase()}`,
      }),
  },
  {
    name: "a field the contract does not have",
    code: "INVALID_PAYLOAD",
    request: async (s) => send(s, asJson({ ...(await valid(s)), bonus: true })),
  },
  {
    name: "null for the reference",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(
        s,
        asJson({ ...(await valid(s)), referenceExternalTransactionId: null }),
      ),
  },
  {
    name: "a number for the amount",
    code: "INVALID_MONEY",
    request: async (s) =>
      send(
        s,
        asJson({ ...(await valid(s)), money: { amount: 25, currency: "BRL" } }),
      ),
  },
  {
    name: "an amount with one decimal",
    code: "INVALID_MONEY",
    request: async (s) =>
      send(s, asJson({ ...(await valid(s)), money: money("1.5") })),
  },
  {
    name: "OPENING as the kind: it is internal, nobody can submit it",
    code: "INVALID_KIND",
    request: async (s) =>
      send(s, asJson({ ...(await valid(s)), kind: "OPENING" })),
  },
  {
    name: "an empty body",
    code: "INVALID_PAYLOAD",
    request: (s) =>
      send(s, {
        body: "",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `e-${uuid()}`,
        },
      }),
  },
  {
    name: "a JSON that does not parse",
    code: "INVALID_PAYLOAD",
    request: (s) =>
      send(s, {
        body: '{"providerId": ',
        headers: {
          "content-type": "application/json",
          "idempotency-key": `e-${uuid()}`,
        },
      }),
  },
  {
    name: "a body of 101 kb",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, asJson({ ...(await valid(s)), gameId: "g".repeat(101 * 1024) })),
  },
  {
    name: "a content type that is not JSON",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, {
        body: JSON.stringify(await valid(s)),
        headers: {
          "content-type": "text/plain",
          "idempotency-key": `e-${uuid()}`,
        },
      }),
  },
  {
    name: "a wallet to create with an unknown field",
    code: "INVALID_PAYLOAD",
    request: (s) =>
      send(s, {
        path: "/wallets",
        ...asJson({
          playerId: uuid(),
          initialBalance: money("1.00"),
          vip: true,
        }),
      }),
  },
  {
    name: "a wallet to create with a negative balance",
    code: "INVALID_MONEY",
    request: (s) =>
      send(s, {
        path: "/wallets",
        ...asJson({ playerId: uuid(), initialBalance: money("-1.00") }),
      }),
  },
  {
    name: "a limit that is not a number on the ledger",
    code: "INVALID_PAYLOAD",
    request: async (s) =>
      send(s, {
        method: "GET",
        path: `/wallets/${(await wallet(s)).id}/ledger?limit=abc`,
      }),
  },
];

for (const row of ROWS) {
  needs("submit", "queries")(
    `${row.name}: 400 ${row.code}, in problem+json, not retryable`,
    async () => {
      const s = await suite();
      const res = await row.request(s);
      expect([
        res.status,
        res.type,
        res.body.errorCode,
        res.body.retryable,
        res.body.status,
      ]).toEqual([400, "application/problem+json", row.code, false, 400]);
    },
  );
}

needs("submit")(
  "a NUL byte in the Idempotency-Key, sent as it is on the wire, is refused and is never a 5xx",
  async () => {
    const s = await suite();
    const body = JSON.stringify(await valid(s));
    const url = new URL(s.cluster.instances[0]!.baseUrl);
    const reply = await new Promise<string>((resolve, reject) => {
      let received = "";
      void Bun.connect({
        hostname: url.hostname,
        port: Number(url.port),
        socket: {
          open: (socket) =>
            void socket.write(
              `POST /wagering/transactions HTTP/1.1\r\nhost: ${url.host}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nidempotency-key: a\u0000b\r\nconnection: close\r\n\r\n${body}`,
            ),
          data: (_socket, chunk) => void (received += chunk.toString()),
          close: () => resolve(received),
          error: (_socket, error) => reject(error),
        },
      });
    });
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1]);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  },
);

needs("submit", "queries")(
  "after all of those nothing was stored: no transaction and no ledger entry came from a request that was refused",
  async () => {
    const s = await suite();
    const [{ n }] = await s.sql.query<{ n: number }>(
      `select count(*)::int as n from wager_transactions where kind <> 'OPENING'`,
    );
    expect(n).toBe(0);
  },
);
