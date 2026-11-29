import { z } from 'zod';
import type { Money } from '../../../shared/domain/money';
import { moneySchema, parseOrThrow, uuidLower } from '../../../shared/http/edge';

const createWalletSchema = z.strictObject({ playerId: uuidLower, initialBalance: moneySchema });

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
