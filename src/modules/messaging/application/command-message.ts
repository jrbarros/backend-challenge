// The command as the queue carries it (README section 10): an envelope `{ messageId, type, occurredAt, data }` whose `data` is the fields of a
// request plus the idempotency key. It is read as strictly as the body of HTTP, through the same schemas and the same rules, so that one
// request is one command and one business hash through either door; what the queue adds (the message id, the key in the body) is the envelope.
import { z } from "zod";
import { AppError } from "../../../shared/errors";
import { parseOrThrow, text } from "../../../shared/http/edge";
import { envelopeHash } from "../../wagering/domain/idempotency";
import {
  type SubmitCommand,
  idempotencyKeySchema,
  submitBodySchema,
  toCommand,
} from "../../wagering/http/wagering.schemas";

export const COMMAND_TYPE = "WagerTransactionRequested";

// The envelope without looking into `data`: the fields of the request are then checked by their own schema, so an invalid amount is
// INVALID_MONEY and an invalid kind INVALID_KIND here as it is over HTTP (the code comes from the first field that failed).
const envelopeSchema = z.strictObject({
  messageId: text(128),
  type: z.literal(COMMAND_TYPE),
  occurredAt: z.iso.datetime({ offset: true }),
  data: z.record(z.string(), z.unknown()),
});
const dataSchema = submitBodySchema.extend({
  idempotencyKey: idempotencyKeySchema,
});

export interface CommandMessage {
  messageId: string;
  cmd: SubmitCommand;
  envelopeHash: string;
}

// Throws an AppError (INVALID_PAYLOAD, INVALID_MONEY, INVALID_KIND): all of them permanent, the consumer sends the message to the dead letters.
export function parseCommandMessage(body: string): CommandMessage {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new AppError("INVALID_PAYLOAD", { detail: "(body): not JSON" });
  }
  const { messageId, data } = parseOrThrow(envelopeSchema, json);
  const { idempotencyKey, ...fields } = parseOrThrow(dataSchema, data);
  const cmd = toCommand(fields, idempotencyKey);
  return {
    messageId,
    cmd,
    envelopeHash: envelopeHash(idempotencyKey, cmd.payloadHash),
  };
}
