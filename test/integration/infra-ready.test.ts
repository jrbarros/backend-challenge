import { expect, test } from "bun:test";
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { TEST_SQS_PORT, waitForInfra } from "../support/compose-wait";

test("waitForInfra returns when PG and SQS are ready", async () => {
  await waitForInfra();
});

test("a FIFO queue can be created right after waitForInfra", async () => {
  await waitForInfra();
  const sqs = new SQSClient({
    endpoint: `http://127.0.0.1:${TEST_SQS_PORT}`,
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  const { QueueUrl } = await sqs.send(
    new CreateQueueCommand({
      QueueName: `probe-${crypto.randomUUID()}.fifo`,
      Attributes: { FifoQueue: "true" },
    }),
  );
  expect(QueueUrl).toContain(`:${TEST_SQS_PORT}/`);
  await sqs.send(new DeleteQueueCommand({ QueueUrl }));
});
