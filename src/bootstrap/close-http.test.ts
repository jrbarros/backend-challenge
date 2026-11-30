import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { closeHttp } from "./close-http";

test("a response that becomes idle during shutdown finishes and cannot keep a 65-second keep-alive server alive", async () => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const held = new Promise<void>((r) => {
    release = r;
  });
  const server = createServer(async (_req, res) => {
    enter();
    await held;
    res.end("complete");
  });
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const response = fetch(`http://127.0.0.1:${port}`).then((r) => r.text());
  await entered;
  let stopped = false;
  const closing = closeHttp(
    {
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    },
    server,
  ).then(() => {
    stopped = true;
  });
  try {
    await Bun.sleep(30);
    expect(stopped).toBe(false); // closing must not destroy the active response
    release();
    expect(await response).toBe("complete");
    expect(
      await Promise.race([
        closing.then(() => "closed"),
        Bun.sleep(1000).then(() => "still open"),
      ]),
    ).toBe("closed");
  } finally {
    release();
    server.closeAllConnections();
    await response.catch(() => undefined);
    await closing;
  }
});
