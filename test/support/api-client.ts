// A typed client for the HTTP API of the spec (section 9), for specs and the load tool.
import type { MoneyProps, SubmitBody } from "./builders";

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}
export interface ApiResponse {
  status: number;
  body: any;
  headers: Headers;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    what: string,
  ) {
    super(
      `${what} answered ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`.slice(
        0,
        400,
      ),
    );
    this.name = "ApiError";
  }
}

export class ApiClient {
  private readonly timeoutMs: number;

  constructor(
    private readonly baseUrl: string,
    opts: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private async request(
    method: string,
    path: string,
    o: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<ApiResponse> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(o.body === undefined ? {} : { "content-type": "application/json" }),
        ...o.headers,
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let body: unknown = text === "" ? undefined : text;
    if (
      text !== "" &&
      (res.headers.get("content-type") ?? "").includes("json")
    ) {
      try {
        body = JSON.parse(text);
      } catch {
        // keep the text: a JSON body that does not parse is something to read, not to hide
      }
    }
    return { status: res.status, body, headers: res.headers };
  }

  // For the calls whose answer is the thing itself: a refusal is an error there.
  private async ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.request(method, path, { body });
    if (res.status < 200 || res.status >= 300)
      throw new ApiError(res.status, res.body, `${method} ${path}`);
    return res.body;
  }

  createWallet(b: {
    playerId: string;
    initialBalance: MoneyProps;
  }): Promise<WalletView> {
    return this.ok("POST", "/wallets", b);
  }
  getWallet(id: string): Promise<WalletView> {
    return this.ok("GET", `/wallets/${encodeURIComponent(id)}`);
  }
  getTransaction(id: string): Promise<any> {
    return this.ok("GET", `/wagering/transactions/${encodeURIComponent(id)}`);
  }
  reconcile(walletId: string): Promise<any> {
    return this.ok(
      "POST",
      `/wallets/${encodeURIComponent(walletId)}/reconciliation`,
    );
  }
  ledger(
    walletId: string,
    q: { cursor?: string; limit?: number } = {},
  ): Promise<any> {
    const params = new URLSearchParams();
    if (q.cursor !== undefined) params.set("cursor", q.cursor);
    if (q.limit !== undefined) params.set("limit", String(q.limit));
    const query = params.toString();
    return this.ok(
      "GET",
      `/wallets/${encodeURIComponent(walletId)}/ledger${query ? `?${query}` : ""}`,
    );
  }

  // Every status is data here (a 503 is something to assert on). key: null sends no Idempotency-Key header.
  submit(
    body: SubmitBody,
    opts: { key?: string | null } = {},
  ): Promise<ApiResponse> {
    const key =
      opts.key === undefined
        ? `${body.providerId}:${body.externalTransactionId}`
        : opts.key;
    return this.request("POST", "/wagering/transactions", {
      body,
      headers: key === null ? {} : { "idempotency-key": key },
    });
  }

  async health(kind: "live" | "ready"): Promise<{ status: number; body: any }> {
    const { status, body } = await this.request("GET", `/health/${kind}`);
    return { status, body };
  }

  // The sum of the series called `name` in /metrics, optionally only those that carry all of `labels`.
  // A name that is not exposed at all is an error: a typo would otherwise read as a counter at 0.
  async metric(
    name: string,
    labels: Record<string, string> = {},
  ): Promise<number> {
    const res = await this.request("GET", "/metrics");
    if (res.status !== 200)
      throw new ApiError(res.status, res.body, "GET /metrics");
    let exposed = false;
    let sum = 0;
    for (const line of String(res.body).split("\n")) {
      if (line.startsWith(`# TYPE ${name} `)) exposed = true;
      const series = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/.exec(
        line,
      );
      if (series?.[1] !== name) continue;
      exposed = true;
      const have = new Map(
        [
          ...(series[2] ?? "").matchAll(
            /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g,
          ),
        ].map((m) => [m[1]!, m[2]!]),
      );
      if (Object.entries(labels).every(([k, v]) => have.get(k) === v))
        sum += Number(series[3]);
    }
    if (!exposed)
      throw new Error(
        `metric "${name}" is not exposed by ${this.baseUrl}/metrics`,
      );
    return sum;
  }
}
