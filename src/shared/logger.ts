// Structured logs, one JSON line per event. The fields a line may carry are a type: the ids of the entities involved and the outcome, never an
// amount, a balance, a player or a payload (the spec forbids financial payloads in logs, and a type is the one check that cannot be forgotten).
// The correlation id follows the request or the message through `await`s by AsyncLocalStorage.
import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import pino, { type DestinationStream, type Logger } from "pino";

export interface LogFields {
  event: string;
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  errorCode?: string;
  durationMs?: number;
  attempt?: number;
  rules?: string[]; // the names of the rules a check found broken (reconciliation): names, never values
}

const scope = new AsyncLocalStorage<{ correlationId: string }>();

export function runWithCorrelation<T>(correlationId: string, fn: () => T): T {
  return scope.run({ correlationId }, fn);
}
export const currentCorrelationId = (): string | undefined =>
  scope.getStore()?.correlationId;

const build = (
  level: string,
  instanceId: string,
  destination?: DestinationStream,
): Logger =>
  pino(
    {
      level,
      base: { instanceId },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
    },
    destination,
  );

let logger = build("info", hostname());

export function configureLogger(o: {
  level: string;
  instanceId: string;
  destination?: DestinationStream;
}): void {
  logger = build(o.level, o.instanceId, o.destination);
}

function write(level: "info" | "warn" | "error", fields: LogFields): void {
  const correlationId = fields.correlationId ?? currentCorrelationId();
  logger[level]({
    ...fields,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

export const log = {
  info: (fields: LogFields) => write("info", fields),
  warn: (fields: LogFields) => write("warn", fields),
  error: (fields: LogFields) => write("error", fields),
};
