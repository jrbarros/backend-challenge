// What a request to submit a transaction has to be, before the use case sees it. HTTP and the queue use the same fields, so one request is one
// command and one hash through either door (the queue adds the idempotency key to the body; HTTP takes it from the header).
import { z } from "zod";
import { AppError } from "../../../shared/errors";
import {
  moneySchema,
  parseOrThrow,
  text,
  uuidLower,
} from "../../../shared/http/edge";
import type { Money } from "../../../shared/domain/money";
import { businessHash } from "../domain/idempotency";
import type { SubmittedKind } from "../domain/wager-transaction";

export const KINDS = [
  "BET",
  "WIN",
  "LOSS",
  "REFUND",
  "ROLLBACK",
] as const satisfies readonly SubmittedKind[];

// The business fields of a request, as the queue repeats them in `data`.
export const submitFields = {
  providerId: text(64),
  externalTransactionId: text(128),
  playerId: uuidLower,
  walletId: uuidLower,
  roundId: text(64),
  gameId: text(64),
  kind: z.enum(KINDS),
  money: moneySchema,
  referenceExternalTransactionId: text(128).optional(),
};
export const submitBodySchema = z.strictObject(submitFields);
export const idempotencyKeySchema = text(255);

export interface SubmitCommand {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: SubmittedKind;
  money: Money;
  referenceExternalTransactionId?: string;
  payloadHash: string;
}

// The rules of the contract that do not fit in a field: an amount above zero (a LOSS carries the bet as information and may be 0.00), and the
// reference a REFUND or a ROLLBACK reverses.
export function toCommand(
  fields: z.output<typeof submitBodySchema>,
  idempotencyKey: string,
): SubmitCommand {
  if (fields.kind !== "LOSS" && !fields.money.isPositive())
    throw new AppError("INVALID_MONEY", {
      detail: `money.amount: must be above zero for a ${fields.kind}`,
    });
  if (
    (fields.kind === "REFUND" || fields.kind === "ROLLBACK") &&
    fields.referenceExternalTransactionId === undefined
  ) {
    throw new AppError("INVALID_PAYLOAD", {
      detail: `referenceExternalTransactionId: a ${fields.kind} needs the transaction it reverses`,
    });
  }
  const {
    providerId,
    externalTransactionId,
    playerId,
    walletId,
    roundId,
    gameId,
    kind,
    money,
    referenceExternalTransactionId,
  } = fields;
  return {
    providerId,
    externalTransactionId,
    idempotencyKey,
    playerId,
    walletId,
    roundId,
    gameId,
    kind,
    money,
    ...(referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId }),
    payloadHash: businessHash({
      providerId,
      externalTransactionId,
      playerId,
      walletId,
      roundId,
      gameId,
      kind,
      money: money.toJSON(),
      referenceExternalTransactionId,
    }),
  };
}

export function parseSubmit(
  body: unknown,
  header: string | undefined,
): SubmitCommand {
  if (header === undefined || header === "")
    throw new AppError("MISSING_IDEMPOTENCY_KEY");
  const idempotencyKey = parseOrThrow(idempotencyKeySchema, header);
  return toCommand(parseOrThrow(submitBodySchema, body), idempotencyKey);
}
