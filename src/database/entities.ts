// The six tables as MikroORM sees them, for the read side and for the check that the entities and the catalog do not drift apart. They are
// described over plain row types (never over the domain classes, which know nothing of the ORM), and only what the application reads through
// the ORM matters: the money path writes explicit SQL. `numeric` is a string and `bigint` is a string, so nothing is rounded on the way.
import { EntitySchema } from "@mikro-orm/postgresql";

export interface WalletRow {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export const WalletSchema = new EntitySchema<WalletRow>({
  name: "WalletRow",
  tableName: "wallets",
  properties: {
    id: { type: "uuid", primary: true },
    playerId: { type: "uuid", fieldName: "player_id" },
    currency: { type: "string", columnType: "text" },
    balance: { type: "string", columnType: "numeric(20,2)" },
    version: { type: "integer" },
    createdAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "created_at",
    },
    updatedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "updated_at",
    },
  },
});

export interface WagerTransactionRow {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  status: string;
  failureCode: string | null;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  resultBalanceAmount: string | null;
  resultBalanceCurrency: string | null;
  expiresAt: Date | null;
  nextAttemptAt: Date | null;
  attempts: number;
  createdAt: Date;
  processedAt: Date | null;
}
export const WagerTransactionSchema = new EntitySchema<WagerTransactionRow>({
  name: "WagerTransactionRow",
  tableName: "wager_transactions",
  properties: {
    id: { type: "uuid", primary: true },
    providerId: {
      type: "string",
      columnType: "text",
      fieldName: "provider_id",
    },
    externalTransactionId: {
      type: "string",
      columnType: "text",
      fieldName: "external_transaction_id",
    },
    idempotencyKey: {
      type: "string",
      columnType: "text",
      fieldName: "idempotency_key",
    },
    payloadHash: {
      type: "string",
      columnType: "text",
      fieldName: "payload_hash",
    },
    walletId: { type: "uuid", fieldName: "wallet_id" },
    playerId: { type: "uuid", fieldName: "player_id" },
    roundId: { type: "string", columnType: "text", fieldName: "round_id" },
    gameId: { type: "string", columnType: "text", fieldName: "game_id" },
    kind: { type: "string", columnType: "text" },
    amount: { type: "string", columnType: "numeric(20,2)" },
    currency: { type: "string", columnType: "text" },
    status: { type: "string", columnType: "text" },
    failureCode: {
      type: "string",
      columnType: "text",
      fieldName: "failure_code",
      nullable: true,
    },
    referenceExternalTransactionId: {
      type: "string",
      columnType: "text",
      fieldName: "reference_external_transaction_id",
      nullable: true,
    },
    referenceTransactionId: {
      type: "uuid",
      fieldName: "reference_transaction_id",
      nullable: true,
    },
    resultBalanceAmount: {
      type: "string",
      columnType: "numeric(20,2)",
      fieldName: "result_balance_amount",
      nullable: true,
    },
    resultBalanceCurrency: {
      type: "string",
      columnType: "text",
      fieldName: "result_balance_currency",
      nullable: true,
    },
    expiresAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "expires_at",
      nullable: true,
    },
    nextAttemptAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "next_attempt_at",
      nullable: true,
    },
    attempts: { type: "integer" },
    createdAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "created_at",
    },
    processedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "processed_at",
      nullable: true,
    },
  },
});

export interface LedgerEntryRow {
  id: string;
  walletId: string;
  transactionId: string;
  direction: string;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
  walletVersion: number;
  createdAt: Date;
}
export const LedgerEntrySchema = new EntitySchema<LedgerEntryRow>({
  name: "LedgerEntryRow",
  tableName: "wallet_ledger_entries",
  properties: {
    id: { type: "uuid", primary: true },
    walletId: { type: "uuid", fieldName: "wallet_id" },
    transactionId: { type: "uuid", fieldName: "transaction_id" },
    direction: { type: "string", columnType: "text" },
    amount: { type: "string", columnType: "numeric(20,2)" },
    currency: { type: "string", columnType: "text" },
    balanceBefore: {
      type: "string",
      columnType: "numeric(20,2)",
      fieldName: "balance_before",
    },
    balanceAfter: {
      type: "string",
      columnType: "numeric(20,2)",
      fieldName: "balance_after",
    },
    walletVersion: { type: "integer", fieldName: "wallet_version" },
    createdAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "created_at",
    },
  },
});

export interface InboxMessageRow {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  processedAt: Date;
}
export const InboxMessageSchema = new EntitySchema<InboxMessageRow>({
  name: "InboxMessageRow",
  tableName: "inbox_messages",
  properties: {
    consumerName: {
      type: "string",
      columnType: "text",
      fieldName: "consumer_name",
      primary: true,
    },
    messageId: {
      type: "string",
      columnType: "text",
      fieldName: "message_id",
      primary: true,
    },
    payloadHash: {
      type: "string",
      columnType: "text",
      fieldName: "payload_hash",
    },
    processedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "processed_at",
    },
  },
});

export interface OutboxMessageRow {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  seq: string;
  attempts: number;
  nextAttemptAt: Date;
  leaseToken: string | null;
  lockedUntil: Date | null;
  publishedAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
  createdAt: Date;
}
export const OutboxMessageSchema = new EntitySchema<OutboxMessageRow>({
  name: "OutboxMessageRow",
  tableName: "outbox_messages",
  properties: {
    id: { type: "uuid", primary: true },
    aggregateId: { type: "uuid", fieldName: "aggregate_id" },
    eventType: { type: "string", columnType: "text", fieldName: "event_type" },
    payload: { type: "json", columnType: "jsonb" },
    seq: { type: "string", columnType: "bigint" },
    attempts: { type: "integer" },
    nextAttemptAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "next_attempt_at",
    },
    leaseToken: { type: "uuid", fieldName: "lease_token", nullable: true },
    lockedUntil: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "locked_until",
      nullable: true,
    },
    publishedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "published_at",
      nullable: true,
    },
    failedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "failed_at",
      nullable: true,
    },
    failureCode: {
      type: "string",
      columnType: "text",
      fieldName: "failure_code",
      nullable: true,
    },
    createdAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "created_at",
    },
  },
});

export interface MessageFailureRow {
  consumerName: string;
  messageId: string;
  failures: number;
  updatedAt: Date;
}
export const MessageFailureSchema = new EntitySchema<MessageFailureRow>({
  name: "MessageFailureRow",
  tableName: "message_failures",
  properties: {
    consumerName: {
      type: "string",
      columnType: "text",
      fieldName: "consumer_name",
      primary: true,
    },
    messageId: {
      type: "string",
      columnType: "text",
      fieldName: "message_id",
      primary: true,
    },
    failures: { type: "integer" },
    updatedAt: {
      type: "Date",
      columnType: "timestamptz",
      fieldName: "updated_at",
    },
  },
});

export const ENTITIES = [
  WalletSchema,
  WagerTransactionSchema,
  LedgerEntrySchema,
  InboxMessageSchema,
  OutboxMessageSchema,
  MessageFailureSchema,
];
