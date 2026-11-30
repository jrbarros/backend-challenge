import type { Server } from "node:http";

// Bun's node:http compatibility can leave a keep-alive socket idle after closeIdleConnections was called while its response was active.
// Reap only idle sockets throughout the close; active responses keep their whole shutdown grace and are never forcefully disconnected.
export async function closeHttp(
  app: { close(): Promise<void> },
  server: Pick<Server, "closeIdleConnections">,
): Promise<void> {
  const sweep = setInterval(() => server.closeIdleConnections(), 25);
  sweep.unref();
  try {
    const closing = app.close(); // stop accepting before sweeping idle connections
    server.closeIdleConnections();
    await closing;
  } finally {
    clearInterval(sweep);
  }
}
