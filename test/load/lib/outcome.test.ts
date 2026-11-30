import { expect, test } from "bun:test";
import { classify } from "./outcome";

test("classify maps 201 and 200 to ok, 422 to business, 409 to conflict, 503 to backpressure, 500 to error", () => {
  expect(classify(201, {}).kind).toBe("ok");
  expect(classify(200, {}).kind).toBe("ok");
  expect(classify(202, {}).kind).toBe("ok"); // any 2xx
  expect(classify(422, {}).kind).toBe("business");
  expect(classify(409, {}).kind).toBe("conflict");
  expect(classify(503, {}).kind).toBe("backpressure");
  expect(classify(500, {}).kind).toBe("error");
});

test("everything else is an error, 4xx and 3xx included, and the status is kept", () => {
  for (const status of [400, 401, 404, 429, 502, 504, 199, 300, 301, 0])
    expect(classify(status, {})).toMatchObject({ kind: "error", status });
  expect(classify(201, {}).status).toBe(201);
});

test("replay flag comes from body.idempotentReplay, and only true counts", () => {
  expect(classify(200, { idempotentReplay: true }).replay).toBe(true);
  expect(classify(201, { idempotentReplay: false }).replay).toBe(false);
  expect(classify(201, {}).replay).toBe(false);
  expect(classify(200, { idempotentReplay: "true" }).replay).toBe(false);
});

test("the transactionId is read when the body carries one", () => {
  expect(classify(201, { transactionId: "t-1" }).transactionId).toBe("t-1");
  expect(classify(201, { transactionId: 7 }).transactionId).toBeUndefined();
  expect(classify(201, {}).transactionId).toBeUndefined();
});

test("a body that is not an object does not break it", () => {
  for (const body of [undefined, null, "bad gateway", 42, []])
    expect(classify(503, body)).toEqual({
      kind: "backpressure",
      status: 503,
      transactionId: undefined,
      replay: false,
    });
});
