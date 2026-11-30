import { z } from "zod";
import type { Money } from "../../../shared/domain/money";
import { AppError } from "../../../shared/errors";
import {
  moneySchema,
  parseOrThrow,
  uuidLower,
} from "../../../shared/http/edge";

const createWalletSchema = z.strictObject({
  playerId: uuidLower,
  initialBalance: moneySchema,
});

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: Money; // zero is allowed: a wallet may open empty
}

export function parseCreateWallet(body: unknown): CreateWalletCommand {
  return parseOrThrow(createWalletSchema, body);
}

// An id in a path.
export function parseUuidParam(value: string): string {
  return parseOrThrow(uuidLower, value);
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// ?limit=: a whole number from 1 to 200, 50 when it is not given.
export function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (
    typeof raw !== "string" ||
    !/^[1-9]\d{0,2}$/.test(raw) ||
    Number(raw) > MAX_LIMIT
  )
    throw new AppError("INVALID_PAYLOAD", {
      detail: `limit: a whole number from 1 to ${MAX_LIMIT}`,
    });
  return Number(raw);
}

// ?cursor=: a string, which the cursor codec then checks; two of them (?cursor=a&cursor=b) are not one.
export function parseCursorParam(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new AppError("INVALID_CURSOR");
  return raw;
}
