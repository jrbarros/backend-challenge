// The configuration of one instance, read from the environment and checked once, at the start: a value that is wrong stops the boot with a
// message that names the variable, instead of showing up as a strange behaviour under load. The names and the defaults are the contract with
// the tests (TEST-DESIGN section 3); the defaults are the values of production. A message never repeats a URL (it may hold a password).
import { hostname } from 'node:os';
import { FAULT_POINTS, type FaultPoint } from '../shared/fault-points';

export const ROLES = ['http', 'consumer', 'publisher', 'worker'] as const;
export type Role = (typeof ROLES)[number];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Timings {
  pendingTtlMs: number;
  pendingBackoffBaseMs: number;
  pendingBackoffCapMs: number;
  pendingPollMs: number;
  recoveryGraceMs: number;
  outboxLeaseMs: number;
  outboxPollMs: number;
  sqsVisibilityTimeoutS: number;
  sqsLongPollS: number;
  handlerTimeoutMs: number;
  breakerCooldownMinMs: number;
  breakerCooldownMaxMs: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  dbPoolMax: number;
  dbAcquireTimeoutMs: number;
  walletMaxInFlight: number;
  walletMaxQueue: number;
  walletMaxWaitMs: number;
  messageMaxFailures: number;
  consumerConcurrency: number; // receive loops of the consumer in one instance
  shutdownGraceMs: number;
  outboxClaimBatch: number; // events a publisher claims at once
  outboxBatchPerAggregate: number; // events of one aggregate in one SendMessageBatch (SQS takes ten)
  outboxParallelism: number; // calls of SendMessageBatch of different aggregates at once
  outboxRequestTimeoutMs: number; // one call; by default a quarter of the lease, to five seconds
  outboxRetentionHours: number; // published events are kept this long
  inboxRetentionDays: number; // inbox rows and message_failures rows are kept this long
  purgeIntervalMs: number; // between two purges of old rows
  pendingLeaseMs: number; // how long a worker's claim of a pending row holds it
  pendingBatch: number; // pending rows a worker claims at once
  pendingConcurrency: number; // wallets a worker resolves at once
}

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  roles: ReadonlySet<Role>;
  port: number;
  instanceId: string;
  databaseUrl: string;
  aws: { endpoint?: string; region: string };
  sqs: { commandQueueUrl?: string; dlqUrl?: string; eventsQueueUrl?: string };
  faultInjection?: FaultPoint;
  logLevel: string;
  timings: Timings;
}

type Env = Record<string, string | undefined>;

// [field, variable, default]: one line each, so the contract is a table that can be read against TEST-DESIGN.
const TIMINGS: [Exclude<keyof Timings, 'outboxRequestTimeoutMs'>, string, number][] = [
  ['pendingTtlMs', 'PENDING_TTL_MS', 3_600_000],
  ['pendingBackoffBaseMs', 'PENDING_BACKOFF_BASE_MS', 1_000],
  ['pendingBackoffCapMs', 'PENDING_BACKOFF_CAP_MS', 300_000],
  ['pendingPollMs', 'PENDING_POLL_MS', 1_000],
  ['recoveryGraceMs', 'RECOVERY_GRACE_MS', 600_000],
  ['outboxLeaseMs', 'OUTBOX_LEASE_MS', 30_000],
  ['outboxPollMs', 'OUTBOX_POLL_MS', 200],
  ['sqsVisibilityTimeoutS', 'SQS_VISIBILITY_TIMEOUT_S', 30],
  ['sqsLongPollS', 'SQS_LONG_POLL_S', 20],
  ['handlerTimeoutMs', 'HANDLER_TIMEOUT_MS', 15_000],
  ['breakerCooldownMinMs', 'BREAKER_COOLDOWN_MIN_MS', 1_000],
  ['breakerCooldownMaxMs', 'BREAKER_COOLDOWN_MAX_MS', 30_000],
  ['lockTimeoutMs', 'LOCK_TIMEOUT_MS', 2_000],
  ['statementTimeoutMs', 'STATEMENT_TIMEOUT_MS', 5_000],
  ['idleInTransactionTimeoutMs', 'IDLE_IN_TRANSACTION_TIMEOUT_MS', 15_000],
  ['dbPoolMax', 'DB_POOL_MAX', 10],
  ['dbAcquireTimeoutMs', 'DB_ACQUIRE_TIMEOUT_MS', 3_000],
  ['walletMaxInFlight', 'WALLET_MAX_IN_FLIGHT', 1],
  ['walletMaxQueue', 'WALLET_MAX_QUEUE', 200],
  ['walletMaxWaitMs', 'WALLET_MAX_WAIT_MS', 5_000],
  ['messageMaxFailures', 'MESSAGE_MAX_FAILURES', 8],
  ['consumerConcurrency', 'CONSUMER_CONCURRENCY', 10],
  ['shutdownGraceMs', 'SHUTDOWN_GRACE_MS', 20_000],
  ['outboxClaimBatch', 'OUTBOX_CLAIM_BATCH', 100],
  ['outboxBatchPerAggregate', 'OUTBOX_BATCH_PER_AGGREGATE', 10],
  ['outboxParallelism', 'OUTBOX_PARALLELISM', 5],
  ['outboxRetentionHours', 'OUTBOX_RETENTION_HOURS', 72],
  ['inboxRetentionDays', 'INBOX_RETENTION_DAYS', 7],
  ['purgeIntervalMs', 'PURGE_INTERVAL_MS', 60_000],
  ['pendingLeaseMs', 'PENDING_LEASE_MS', 30_000],
  ['pendingBatch', 'PENDING_BATCH', 20],
  ['pendingConcurrency', 'PENDING_CONCURRENCY', 4],
];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const NODE_ENVS = ['development', 'test', 'production'] as const;

// An empty variable is an unset one (that is what `${VAR:-}` in a compose file gives).
const raw = (env: Env, name: string): string | undefined => (env[name] === undefined || env[name] === '' ? undefined : env[name]);

// Decimal digits only: Number() would accept "0x10", "1e3" and "false" as something.
function integer(env: Env, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = raw(env, name);
  if (value === undefined) return fallback;
  const n = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n > max) throw new ConfigError(`${name} must be a positive whole number${max === Number.MAX_SAFE_INTEGER ? '' : ` up to ${max}`}, written in decimal digits: got "${value}"`);
  return n;
}

// A claim of up to `outboxClaimBatch` events is sent in calls of `outboxBatchPerAggregate`, `outboxParallelism` at a time, and each call may take as
// long as the request timeout: the lease must outlast all the rounds, twice over, or another publisher would claim events that are still being sent.
export function validateOutboxTimings(t: Timings): void {
  const rounds = Math.ceil(t.outboxClaimBatch / t.outboxBatchPerAggregate / t.outboxParallelism);
  const minimum = rounds * t.outboxRequestTimeoutMs * 2;
  if (t.outboxLeaseMs < minimum) {
    throw new ConfigError(
      `OUTBOX_LEASE_MS is ${t.outboxLeaseMs} ms, and with OUTBOX_REQUEST_TIMEOUT_MS at ${t.outboxRequestTimeoutMs} ms a claim of ${t.outboxClaimBatch} events (${rounds} rounds of calls, twice over) needs at least ${minimum} ms: lengthen the lease or shorten the timeout`,
    );
  }
}

export function loadConfig(env: Env): Config {
  const nodeEnv = raw(env, 'NODE_ENV');
  if (!(NODE_ENVS as readonly (string | undefined)[]).includes(nodeEnv)) throw new ConfigError(`NODE_ENV must be one of ${NODE_ENVS.join(', ')}: got "${nodeEnv ?? ''}"`);

  const databaseUrl = raw(env, 'DATABASE_URL');
  if (!databaseUrl) throw new ConfigError('DATABASE_URL is not set');
  let protocol: string;
  try {
    protocol = new URL(databaseUrl).protocol;
  } catch {
    throw new ConfigError('DATABASE_URL is not a valid URL');
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') throw new ConfigError(`DATABASE_URL must be a postgres URL, but its scheme is "${protocol}"`);

  const pieces = (raw(env, 'APP_ROLES') ?? ROLES.join(',')).split(',').map((s) => s.trim());
  const unknown = pieces.find((p) => !(ROLES as readonly string[]).includes(p));
  if (unknown !== undefined) throw new ConfigError(`APP_ROLES has "${unknown}", which is not one of ${ROLES.join(', ')}`);
  const roles = new Set(pieces as Role[]);

  const sqs = { commandQueueUrl: raw(env, 'SQS_COMMAND_QUEUE_URL'), dlqUrl: raw(env, 'SQS_DLQ_URL'), eventsQueueUrl: raw(env, 'SQS_EVENTS_QUEUE_URL') };
  if (roles.has('consumer')) {
    if (!sqs.commandQueueUrl) throw new ConfigError('SQS_COMMAND_QUEUE_URL is not set, and the consumer role needs it');
    if (!sqs.dlqUrl) throw new ConfigError('SQS_DLQ_URL is not set, and the consumer role needs it');
  }
  if (roles.has('publisher') && !sqs.eventsQueueUrl) throw new ConfigError('SQS_EVENTS_QUEUE_URL is not set, and the publisher role needs it');
  const queues: [string, string | undefined][] = [['SQS_COMMAND_QUEUE_URL', sqs.commandQueueUrl], ['SQS_DLQ_URL', sqs.dlqUrl], ['SQS_EVENTS_QUEUE_URL', sqs.eventsQueueUrl]];
  for (const [i, [a, urlA]] of queues.entries()) {
    for (const [b, urlB] of queues.slice(i + 1)) {
      // events published to the command queue would be consumed as commands, and dead letters sent back would loop: the three are three queues
      if (urlA !== undefined && urlA === urlB) throw new ConfigError(`${a} and ${b} must be different queues`);
    }
  }

  const fault = raw(env, 'FAULT_INJECTION');
  if (fault !== undefined && !(FAULT_POINTS as readonly string[]).includes(fault)) throw new ConfigError(`FAULT_INJECTION must be empty or one of ${FAULT_POINTS.join(', ')}: got "${fault}"`);
  if (fault !== undefined && nodeEnv !== 'test') throw new ConfigError(`FAULT_INJECTION is set to "${fault}" but NODE_ENV is "${nodeEnv}": failure hooks exist only when NODE_ENV is test`);

  const logLevel = raw(env, 'LOG_LEVEL') ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}: got "${logLevel}"`);

  const timings = Object.fromEntries(TIMINGS.map(([field, name, fallback]) => [field, integer(env, name, fallback)])) as unknown as Timings;
  // derived from the lease, so that the default can never break the rule of validateOutboxTimings; an explicit value can
  timings.outboxRequestTimeoutMs = integer(env, 'OUTBOX_REQUEST_TIMEOUT_MS', Math.max(1, Math.min(5_000, Math.floor(timings.outboxLeaseMs / 4))));
  if (roles.has('publisher')) validateOutboxTimings(timings);

  return {
    nodeEnv: nodeEnv as Config['nodeEnv'],
    roles,
    port: integer(env, 'PORT', 3000, 65535),
    instanceId: raw(env, 'INSTANCE_ID') ?? hostname(),
    databaseUrl,
    aws: { endpoint: raw(env, 'AWS_ENDPOINT_URL'), region: raw(env, 'AWS_REGION') ?? 'us-east-1' },
    sqs,
    faultInjection: fault as FaultPoint | undefined,
    logLevel,
    timings,
  };
}
