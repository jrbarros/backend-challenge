// A TCP proxy for fault tests, placed between the app and Postgres or SQS.
//   forward    bytes flow both ways; every chunk is delayed by the latency, in each direction
//   drop       the listener closes (new connections are refused) and every open connection is reset
//   blackhole  connections are accepted and nothing is answered; bytes are held and flow again, in order, on forward
import type { Socket, TCPSocketListener } from "bun";

export type ProxyMode = "forward" | "drop" | "blackhole";
export interface TcpProxy {
  port: number;
  setMode(mode: ProxyMode): void;
  setLatency(ms: number): void;
  connections(): number;
  close(): Promise<void>;
}

// One direction of one connection. The end of the stream is a null chunk, so a close never overtakes the bytes before it.
interface Pipe {
  queue: { at: number; chunk: Uint8Array | null }[];
  to?: Socket<Link>;
  timer?: ReturnType<typeof setTimeout>;
}
interface Link {
  client: Socket<Link>;
  upstream?: Socket<Link>;
  toUpstream: Pipe;
  toClient: Pipe;
  open: number;
}

// shortcut: chunks wait in the queue as Bun hands them over, without a copy. Bun 1.3.5 gives each data callback its own Buffer
// (8 connections x 4 MB held until the end came out intact); if an upgrade reuses it, copy with Uint8Array.from(chunk) in `push`.
// shortcut: a client that closes during a blackhole has its end of stream held with its bytes and the upstream sees both on forward;
// a drop or close() discards them.
export async function startTcpProxy(
  target: { host: string; port: number },
  listenPort = 0,
): Promise<TcpProxy> {
  let mode: ProxyMode = "forward";
  let latencyMs = 0;
  let closed = false;
  let listener: TCPSocketListener<Link> | undefined;
  const links = new Set<Link>();

  // Writes what is due, in order. A write the socket only took in part stops here and goes on at the socket's drain.
  const pump = (pipe: Pipe): void => {
    clearTimeout(pipe.timer); // one timer per pipe
    while (pipe.to && mode === "forward" && pipe.queue.length) {
      const head = pipe.queue[0];
      const due = head.at - performance.now();
      if (due > 0) {
        pipe.timer = setTimeout(() => pump(pipe), due);
        return;
      }
      if (head.chunk === null) {
        pipe.to.end();
      } else {
        const written = pipe.to.write(head.chunk);
        if (written < head.chunk.length) {
          if (written > 0) head.chunk = head.chunk.subarray(written);
          return;
        }
      }
      pipe.queue.shift();
    }
  };
  const push = (pipe: Pipe, chunk: Uint8Array | null): void => {
    pipe.queue.push({ at: performance.now() + latencyMs, chunk });
    pump(pipe);
  };
  const kill = (link: Link): void => {
    links.delete(link);
    link.client.terminate();
    link.upstream?.terminate();
  };
  // One side closed: pass its end of stream on; the link is forgotten when both sides are closed.
  const sideClosed = (link: Link, toOther: Pipe): void => {
    push(toOther, null);
    if (--link.open === 0) links.delete(link);
  };

  const listen = (port: number): TCPSocketListener<Link> =>
    Bun.listen<Link>({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(client) {
          const link: Link = {
            client,
            open: 2,
            toUpstream: { queue: [] },
            toClient: { queue: [], to: client },
          };
          client.data = link;
          links.add(link);
          void Bun.connect<Link>({
            hostname: target.host,
            port: target.port,
            socket: {
              open(upstream) {
                if (!links.has(link)) return upstream.terminate(); // dropped while connecting; no test reaches this window on loopback
                link.upstream = upstream;
                link.toUpstream.to = upstream;
                pump(link.toUpstream);
              },
              data: (_upstream, chunk) => push(link.toClient, chunk),
              drain: () => pump(link.toUpstream),
              close: () => sideClosed(link, link.toClient),
              connectError: () => kill(link),
            },
          });
        },
        data: (client, chunk) => push(client.data.toUpstream, chunk),
        drain: (client) => pump(client.data.toClient),
        close: (client) => sideClosed(client.data, client.data.toUpstream),
      },
    });

  listener = listen(listenPort);
  const port = listener.port;
  const dropAll = (): void => {
    listener?.stop();
    listener = undefined;
    for (const link of links) kill(link);
  };

  return {
    port,
    setMode(next) {
      if (closed) throw new Error("tcp proxy is closed");
      mode = next;
      if (next === "drop") return dropAll();
      listener ??= listen(port); // back from a drop: same port
      if (next === "forward") {
        for (const link of links) {
          pump(link.toUpstream); // release what a blackhole held
          pump(link.toClient);
        }
      }
    },
    setLatency(ms) {
      latencyMs = ms;
    },
    connections: () => links.size,
    async close() {
      closed = true;
      dropAll();
    },
  };
}
