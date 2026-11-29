import { SQSClient } from '@aws-sdk/client-sqs';
import type { Config } from '../../../config/config';

// The client of the consumer, and (health) the one that answers the question "is the queue there?" without waiting for an answer: one attempt,
// one second. An endpoint in the configuration means an emulator, and an emulator takes any credentials: without keys in the environment it
// is given fixed ones, so the process starts the same way against LocalStack with nothing exported. Against AWS the default chain is used.
export function createSqsClient(config: Config, o: { health?: boolean } = {}): SQSClient {
  const emulator = config.aws.endpoint !== undefined && process.env.AWS_ACCESS_KEY_ID === undefined;
  return new SQSClient({
    region: config.aws.region,
    endpoint: config.aws.endpoint,
    ...(emulator ? { credentials: { accessKeyId: 'test', secretAccessKey: 'test' } } : {}),
    ...(o.health ? { maxAttempts: 1, requestHandler: { requestTimeout: 1_000, connectionTimeout: 1_000 } } : {}),
  });
}
