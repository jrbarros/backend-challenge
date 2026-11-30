// The TCP proxy of the fault tests in a process of its own, with the same switches. For the load test: there the proxies stand between the app
// and Postgres and SQS for the whole run, and inside the process of the generator every byte the system sent to its database and its queue
// waited for the generator's own event loop, which was busy making the load. Three full runs measured that as an outbox ten minutes behind;
// with the proxies out of the generator the same system keeps up.
import { startTcpProxy, type ProxyMode, type TcpProxy } from "./tcp-proxy";

export async function startTcpProxyProcess(target: {
  host: string;
  port: number;
}): Promise<TcpProxy> {
  const proc = Bun.spawn(
    [process.execPath, import.meta.path, target.host, String(target.port)],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let said = "";
  while (!said.includes("\n")) {
    const { value, done } = await reader.read();
    if (done)
      throw new Error("the proxy process ended before it said its port");
    said += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const port = Number(said.split("\n")[0]);
  if (!Number.isInteger(port) || port <= 0)
    throw new Error(
      `the proxy process said "${said.trim()}" where its port was expected`,
    );
  // one line for each switch; it takes effect when the other process reads it, a moment later
  const say = (line: string) => {
    proc.stdin.write(`${line}\n`);
    proc.stdin.flush();
  };
  return {
    port,
    setMode: (mode) => say(`mode ${mode}`),
    setLatency: (ms) => say(`latency ${ms}`),
    connections: () => Number.NaN, // it is the other process that knows
    close: async () => {
      proc.stdin.end(); // the end of its input is the order to stop, and it is also what a parent that died leaves behind
      await proc.exited;
    },
  };
}

if (import.meta.main) {
  const [host, port] = process.argv.slice(2);
  const proxy = await startTcpProxy({ host: host!, port: Number(port) });
  console.log(proxy.port);
  for await (const line of console) {
    const [what, value] = line.trim().split(" ");
    if (what === "mode") proxy.setMode(value as ProxyMode);
    else if (what === "latency") proxy.setLatency(Number(value));
  }
  await proxy.close();
}
