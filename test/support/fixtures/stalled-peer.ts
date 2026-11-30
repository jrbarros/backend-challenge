// A TCP peer in its own process that stops reading for a while: the kernel buffers of whoever feeds it fill up,
// so that sender's writes come back partial (same-process peers cannot stall, they share the event loop).
//   bun stalled-peer.ts client <port> <bytes> <stallMs>  connects, sends "go", stalls, reads <bytes>, prints their sha1
//   bun stalled-peer.ts server <port> <bytes> <stallMs>  listens, prints "ready", stalls on the first connection, reads <bytes>, prints their sha1
export {}; // a module, so top-level await type-checks
const [role, portArg, bytesArg, stallArg] = process.argv.slice(2);
const port = Number(portArg);
const bytes = Number(bytesArg);
const stallMs = Number(stallArg);
const hash = new Bun.CryptoHasher("sha1");
let seen = 0;

const reading = {
  async data(_socket: unknown, chunk: Uint8Array) {
    hash.update(chunk);
    seen += chunk.length;
    if (seen < bytes) return;
    await Bun.write(Bun.stdout, `${hash.digest("hex")}\n`);
    process.exit(0);
  },
};

if (role === "client") {
  await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      ...reading,
      open(socket) {
        socket.write("go");
        Bun.sleepSync(stallMs);
      },
    },
  });
} else {
  Bun.listen({
    hostname: "127.0.0.1",
    port,
    socket: {
      ...reading,
      open() {
        Bun.sleepSync(stallMs);
      },
    },
  });
  await Bun.write(Bun.stdout, "ready\n");
}
