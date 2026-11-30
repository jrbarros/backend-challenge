// What an answer of the API means for the report: only a 5xx other than 503 and the statuses nobody planned for are errors of the system.
export type Outcome = {
  kind: "ok" | "business" | "conflict" | "backpressure" | "error";
  status: number;
  transactionId?: string;
  replay?: boolean;
};

export function classify(status: number, body: unknown): Outcome {
  const kind =
    status >= 200 && status < 300
      ? "ok"
      : status === 422
        ? "business"
        : status === 409
          ? "conflict"
          : status === 503
            ? "backpressure"
            : "error";
  const fields =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    kind,
    status,
    transactionId:
      typeof fields.transactionId === "string"
        ? fields.transactionId
        : undefined,
    replay: fields.idempotentReplay === true,
  };
}
