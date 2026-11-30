// Small builders for the payloads of the spec (sections 9 and 10), so a test says what matters and nothing else.

export type WagerKind = "BET" | "WIN" | "LOSS" | "REFUND" | "ROLLBACK"; // OPENING is internal: it cannot be submitted
export interface MoneyProps {
  amount: string;
  currency: string;
}
export interface SubmitBody {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}
export interface WagerMessage {
  messageId: string;
  type: "WagerTransactionRequested";
  occurredAt: string;
  data: SubmitBody & { idempotencyKey: string };
}

export const uuid = (): string => Bun.randomUUIDv7();
export const money = (amount: string, currency = "BRL"): MoneyProps => ({
  amount,
  currency,
});
export const range = (n: number): number[] =>
  Array.from({ length: n }, (_, i) => i);

export function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const group = groups.get(k);
    if (group) group.push(x);
    else groups.set(k, [x]);
  }
  return groups;
}

export function wagerBody(o: {
  wallet: { id: string; playerId: string };
  kind: WagerKind;
  amount: string;
  providerId?: string;
  externalId?: string;
  roundId?: string;
  reference?: string;
}): SubmitBody {
  return {
    providerId: o.providerId ?? "provider-a",
    externalTransactionId: o.externalId ?? `tx-${uuid()}`,
    playerId: o.wallet.playerId,
    walletId: o.wallet.id,
    roundId: o.roundId ?? "round-987",
    gameId: "fortune-chimp",
    kind: o.kind,
    money: money(o.amount),
    ...(o.reference === undefined
      ? {}
      : { referenceExternalTransactionId: o.reference }),
  };
}

// The same transaction as an SQS command: the envelope of section 10 around the body, with the idempotency key in `data`.
export function wagerMessage(
  body: SubmitBody,
  o: { messageId?: string; key?: string } = {},
): WagerMessage {
  return {
    messageId: o.messageId ?? `msg-${uuid()}`,
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data: {
      ...body,
      idempotencyKey:
        o.key ?? `${body.providerId}:${body.externalTransactionId}`,
    },
  };
}
