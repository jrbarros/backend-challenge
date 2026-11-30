import { afterEach, expect, test } from "bun:test";
import type { Socket } from "bun";
import { holdsFor, pollUntil } from "./poll";
import { startTcpProxy } from "./tcp-proxy";
import { startTcpProxyProcess } from "./tcp-proxy-process";

type Plain = Socket<undefined>;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Socket.write may take only part of the data: the rest goes out on `drain`.
const pending = new WeakMap<Plain, { data: Uint8Array; sent: number }>();
function flush(socket: Plain): void {
  const job = pending.get(socket);
  while (job && job.sent < job.data.length) {
    const n = socket.write(job.data, job.sent, job.data.length - job.sent);
    if (n <= 0) return;
    job.sent += n;
  }
}
function sendAll(socket: Plain, data: Uint8Array): void {
  pending.set(socket, { data, sent: 0 });
  flush(socket);
}

// Stands in for Postgres or SQS. By default it answers "re:" + what it got; `onData` replaces that.
function startUpstream(onData?: (socket: Plain, chunk: Buffer) => void) {
  const got: Buffer[] = [];
  const sockets = new Set<Plain>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (s) => {
        sockets.add(s);
      },
      close: (s) => {
        sockets.delete(s);
      },
      drain: flush,
      data: (s, chunk) => {
        got.push(chunk);
        if (onData) onData(s, chunk);
        else s.write(Buffer.concat([Buffer.from("re:"), chunk]));
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { port: server.port, sockets, received: () => Buffer.concat(got) };
}

function freePort(): number {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = probe;
  probe.stop(true);
  return port;
}
const sha1 = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha1").update(data).digest("hex");
const pattern = (size: number) =>
  new Uint8Array(size).map((_, i) => (i * 31 + (i >> 8)) & 0xff);
const stalledPeer = new URL("./fixtures/stalled-peer.ts", import.meta.url)
  .pathname;

async function startProxy(upstreamPort: number, listenPort?: number) {
  const proxy = await startTcpProxy(
    { host: "127.0.0.1", port: upstreamPort },
    listenPort,
  );
  cleanups.push(() => proxy.close().catch(() => undefined));
  return proxy;
}

async function connect(port: number) {
  const got: Buffer[] = [];
  let size = 0;
  let closed = false;
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data: (_s, chunk) => {
        got.push(chunk);
        size += chunk.length;
      },
      drain: flush,
      close: () => {
        closed = true;
      },
    },
  });
  cleanups.push(() => socket.end());
  return {
    socket,
    size: () => size,
    text: () => Buffer.concat(got).toString(),
    closed: () => closed,
  };
}

const wait = { timeoutMs: 3_000, intervalMs: 5 };

test("forward relays bytes both ways", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  client.socket.write("hello");
  await pollUntil(() => client.text() === "re:hello", {
    ...wait,
    description: "the answer of the upstream",
  });
  expect(upstream.received().toString()).toBe("hello"); // the proxy adds nothing on the way up
});

test("a client that stops reading loses nothing: the proxy goes on at the drain", async () => {
  const size = 8 * 1024 * 1024;
  const payload = pattern(size);
  const upstream = startUpstream((socket) => sendAll(socket, payload)); // any bytes from the client start the download
  const proxy = await startProxy(upstream.port);
  const peer = Bun.spawn(
    [
      process.execPath,
      stalledPeer,
      "client",
      String(proxy.port),
      String(size),
      "400",
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  cleanups.push(() => peer.kill());
  expect((await new Response(peer.stdout).text()).trim()).toBe(sha1(payload));
});

test("an upstream that stops reading loses nothing: the proxy goes on at the drain", async () => {
  const size = 8 * 1024 * 1024;
  const payload = pattern(size);
  const port = freePort();
  const peer = Bun.spawn(
    [
      process.execPath,
      stalledPeer,
      "server",
      String(port),
      String(size),
      "400",
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  cleanups.push(() => peer.kill());
  const reader = peer.stdout.getReader();
  expect(
    Buffer.from((await reader.read()).value ?? [])
      .toString()
      .trim(),
  ).toBe("ready");
  const proxy = await startProxy(port);
  const client = await connect(proxy.port);
  sendAll(client.socket, payload);
  let rest = "";
  for (
    let chunk = await reader.read();
    !chunk.done;
    chunk = await reader.read()
  )
    rest += Buffer.from(chunk.value).toString();
  expect(rest.trim()).toBe(sha1(payload));
});

test("drop refuses new connections and closes the open ones within 100 ms", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const open = await connect(proxy.port);
  open.socket.write("a");
  await pollUntil(() => open.text() === "re:a", {
    ...wait,
    description: "the connection to work first",
  });
  expect(proxy.connections()).toBe(1);

  proxy.setMode("drop");
  await pollUntil(() => open.closed(), {
    timeoutMs: 100,
    intervalMs: 5,
    description: "the open connection to close",
  });
  await pollUntil(() => upstream.sockets.size === 0, {
    timeoutMs: 100,
    intervalMs: 5,
    description: "the connection to the upstream to close",
  });
  expect(proxy.connections()).toBe(0);
  await expect(connect(proxy.port)).rejects.toThrow();
});

test("restore: any other mode accepts connections again on the same port", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const port = proxy.port;
  proxy.setMode("drop");
  proxy.setMode("drop"); // idempotent
  proxy.setMode("forward");
  proxy.setMode("forward"); // idempotent: it must not listen twice
  expect(proxy.port).toBe(port);
  const again = await connect(port);
  again.socket.write("b");
  await pollUntil(() => again.text() === "re:b", {
    ...wait,
    description: "the answer after the restore",
  });

  proxy.setMode("drop");
  proxy.setMode("blackhole"); // not only forward listens again
  const frozen = await connect(port);
  expect(frozen.closed()).toBe(false);
});

test("blackhole accepts the connection, forwards nothing and answers nothing", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  proxy.setMode("blackhole");
  const client = await connect(proxy.port);
  client.socket.write("hello");
  await holdsFor(
    () => {
      expect(client.text()).toBe("");
      expect(client.closed()).toBe(false);
      expect(upstream.received().length).toBe(0);
    },
    { durationMs: 300 },
  );
  expect(proxy.connections()).toBe(1);
});

test("blackhole holds the bytes of open connections and releases them in order on forward", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  client.socket.write("one");
  await pollUntil(() => client.text() === "re:one", {
    ...wait,
    description: "the first answer",
  });

  proxy.setMode("blackhole");
  client.socket.write("two");
  await Bun.sleep(20);
  client.socket.write("three");
  await holdsFor(
    () => {
      expect(upstream.received().toString()).toBe("one");
      expect(client.text()).toBe("re:one");
    },
    { durationMs: 150 },
  );

  proxy.setMode("forward");
  await pollUntil(() => upstream.received().toString() === "onetwothree", {
    ...wait,
    description: "the held bytes to reach the upstream",
  });
  await pollUntil(
    () => client.text().startsWith("re:one") && client.text().endsWith("three"),
    { ...wait, description: "the answers to reach the client" },
  );
});

test("blackhole holds what the upstream says too, and delivers it on forward", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  client.socket.write("hi");
  await pollUntil(() => client.text() === "re:hi", {
    ...wait,
    description: "the connection to work first",
  });

  proxy.setMode("blackhole");
  for (const socket of upstream.sockets) socket.write("late"); // the upstream speaks while frozen, the client says nothing
  await holdsFor(() => expect(client.text()).toBe("re:hi"), {
    durationMs: 150,
  });

  proxy.setMode("forward");
  await pollUntil(() => client.text() === "re:hilate", {
    ...wait,
    description: "the held bytes to reach the client",
  });
});

test("latency adds at least the configured delay to each chunk, in each direction", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  proxy.setLatency(80);
  const start = performance.now();
  client.socket.write("x");
  await pollUntil(() => client.text() === "re:x", {
    ...wait,
    description: "the delayed answer",
  });
  const took = performance.now() - start;
  expect(took).toBeGreaterThanOrEqual(160); // 80 up + 80 down
  expect(took).toBeLessThan(320); // and not applied twice

  proxy.setLatency(0);
  const again = performance.now();
  client.socket.write("y");
  await pollUntil(() => client.text() === "re:xre:y", {
    ...wait,
    description: "the answer without delay",
  });
  expect(performance.now() - again).toBeLessThan(80);
});

test("chunks keep their order when the latency drops while they are in flight", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  proxy.setLatency(100);
  client.socket.write("A");
  await Bun.sleep(20);
  proxy.setLatency(0);
  client.socket.write("B"); // must not overtake A
  await pollUntil(() => upstream.received().length === 2, {
    ...wait,
    description: "both chunks at the upstream",
  });
  expect(upstream.received().toString()).toBe("AB");
});

test("delayed chunks arrive whole and in order", async () => {
  const upstream = startUpstream((socket, chunk) => {
    socket.write(chunk);
  });
  const proxy = await startProxy(upstream.port);
  const client = await connect(proxy.port);
  proxy.setLatency(20);
  const parts = Array.from(
    { length: 200 },
    (_, i) => `[${i}:${String.fromCharCode(97 + (i % 26)).repeat(500)}]`,
  );
  for (const part of parts) {
    client.socket.write(part);
    await Bun.sleep(1); // about 20 chunks are in flight at any moment
  }
  const sent = parts.join("");
  await pollUntil(() => client.size() >= sent.length, {
    ...wait,
    description: "the echo of every chunk",
  });
  expect(client.text()).toBe(sent);
});

test("a close arrives after the last bytes in both directions, even with latency", async () => {
  const hangsUp = startUpstream((socket, chunk) => {
    socket.write(Buffer.concat([Buffer.from("bye:"), chunk]));
    socket.end();
  });
  const proxyA = await startProxy(hangsUp.port);
  proxyA.setLatency(50);
  const caller = await connect(proxyA.port);
  caller.socket.write("x");
  await pollUntil(() => caller.closed(), {
    ...wait,
    description: "the hang up to reach the client",
  });
  expect(caller.text()).toBe("bye:x"); // the answer was not lost to the close

  const sink = startUpstream((_socket, _chunk) => {});
  const proxyB = await startProxy(sink.port);
  proxyB.setLatency(50);
  const speaker = await connect(proxyB.port);
  speaker.socket.end("last words");
  await pollUntil(() => sink.received().toString() === "last words", {
    ...wait,
    description: "the last words at the upstream",
  });
  await pollUntil(() => sink.sockets.size === 0 && proxyB.connections() === 0, {
    ...wait,
    description: "the hang up to reach the upstream",
  });
});

test("a client that closes during a blackhole is passed on, bytes then close, when forwarding resumes", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  proxy.setMode("blackhole");
  const client = await connect(proxy.port);
  client.socket.end("bye");
  await holdsFor(() => expect(upstream.received().length).toBe(0), {
    durationMs: 150,
  });

  proxy.setMode("forward");
  await pollUntil(() => upstream.received().toString() === "bye", {
    ...wait,
    description: "the held bytes at the upstream",
  });
  await pollUntil(
    () => upstream.sockets.size === 0 && proxy.connections() === 0,
    { ...wait, description: "the held close at the upstream" },
  );
});

test("connections() counts the open client connections", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  expect(proxy.connections()).toBe(0);
  const a = await connect(proxy.port);
  const b = await connect(proxy.port);
  await pollUntil(() => proxy.connections() === 2, {
    ...wait,
    description: "both connections to be accepted",
  }); // accept runs a tick after the client connect
  a.socket.end();
  await pollUntil(() => proxy.connections() === 1, {
    ...wait,
    description: "one connection left",
  });
  b.socket.end();
  await pollUntil(() => proxy.connections() === 0, {
    ...wait,
    description: "no connection left",
  });
});

test("a client is closed when the upstream is unreachable", async () => {
  const proxy = await startProxy(freePort()); // nobody listens there
  const client = await connect(proxy.port);
  await pollUntil(() => client.closed(), {
    ...wait,
    description: "the client to be closed",
  });
  await pollUntil(() => proxy.connections() === 0, {
    ...wait,
    description: "the link to be forgotten",
  });
});

test("close() resets the open connections, frees the port and ends the proxy", async () => {
  const upstream = startUpstream();
  const proxy = await startProxy(upstream.port);
  const open = await connect(proxy.port);
  await pollUntil(() => proxy.connections() === 1, {
    ...wait,
    description: "the connection to be accepted",
  });
  await proxy.close();
  await pollUntil(() => open.closed(), {
    timeoutMs: 100,
    intervalMs: 5,
    description: "the open connection to close",
  });
  await pollUntil(() => upstream.sockets.size === 0, {
    timeoutMs: 100,
    intervalMs: 5,
    description: "the connection to the upstream to close",
  });
  await expect(connect(proxy.port)).rejects.toThrow();
  expect(() => proxy.setMode("forward")).toThrow(/closed/);
});

test("listenPort picks the port the proxy listens on", async () => {
  const wanted = freePort();
  const proxy = await startProxy(startUpstream().port, wanted);
  expect(proxy.port).toBe(wanted);
});

// For the load test: there the proxies are in the path of everything the system says to its database and its queue, for the whole run, and
// inside the process of the generator every one of those bytes waited for an event loop that was busy making the load.
test("a proxy in a process of its own forwards, refuses and resets when told to drop, forwards again, and goes away with its owner", async () => {
  const upstream = startUpstream();
  const proxy = await startTcpProxyProcess({
    host: "127.0.0.1",
    port: upstream.port,
  });
  cleanups.push(() => proxy.close().catch(() => undefined));
  const first = await connect(proxy.port);
  sendAll(first.socket, Buffer.from("ping"));
  await pollUntil(() => first.text() === "re:ping", {
    timeoutMs: 3_000,
    description: "the answer through the proxy",
  });

  proxy.setMode("drop"); // said to another process: it takes effect a moment later
  await pollUntil(() => first.closed(), {
    timeoutMs: 3_000,
    description: "the open connection to be reset",
  });
  await pollUntil(
    async () =>
      Bun.connect({
        hostname: "127.0.0.1",
        port: proxy.port,
        socket: { data() {} },
      }).then(
        (s) => (s.end(), false),
        () => true,
      ),
    { timeoutMs: 3_000, description: "new connections to be refused" },
  );

  proxy.setMode("forward");
  const again = await pollUntil(
    () => connect(proxy.port).catch(() => undefined),
    { timeoutMs: 3_000, description: "the proxy to listen again" },
  );
  sendAll(again.socket, Buffer.from("pong"));
  await pollUntil(() => again.text() === "re:pong", {
    timeoutMs: 3_000,
    description: "the answer after the cut",
  });

  await proxy.close();
  await pollUntil(
    async () =>
      Bun.connect({
        hostname: "127.0.0.1",
        port: proxy.port,
        socket: { data() {} },
      }).then(
        (s) => (s.end(), false),
        () => true,
      ),
    { timeoutMs: 3_000, description: "the process of the proxy to be gone" },
  );
});
