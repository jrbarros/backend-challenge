// The faults of L-7 and L-8 when the system runs in containers: Docker makes them, where the processes of a developer's machine have a TCP proxy
// in front of each dependency. The queue is cut by taking its container off the network (its name stops resolving and its packets go nowhere),
// and Postgres is paused as a process is paused (the connections stay open and nothing answers). The Engine API is spoken over its socket, so
// the container that runs the load needs that socket and no docker binary.
import type { ProxyMode } from "../../support/tcp-proxy";

// What L-7 and L-8 ask of whatever stands between the app and a dependency: a TCP proxy is one, and so are the two below.
export interface Switch {
  setMode(mode: ProxyMode): void | Promise<void>;
}
export interface DockerApi {
  post(path: string, body?: unknown): Promise<{ status: number; text: string }>;
}

export const dockerApi = (socketPath = "/var/run/docker.sock"): DockerApi => ({
  async post(path, body) {
    const init = {
      unix: socketPath,
      method: "POST",
      headers:
        body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    const res = await fetch(`http://docker${path}`, init as RequestInit);
    return { status: res.status, text: await res.text() };
  },
});

// Asking for what is already so is not a failure: the restore of a scenario runs in a `finally`, whether or not the fault was ever made.
async function ask(
  api: DockerApi,
  path: string,
  body: unknown,
  alreadySo: RegExp,
): Promise<void> {
  const { status, text } = await api.post(path, body);
  if (status < 300 || alreadySo.test(text)) return;
  throw new Error(`docker ${path} answered ${status}: ${text}`);
}

export const pauseSwitch = (api: DockerApi, container: string): Switch => ({
  async setMode(mode) {
    if (mode === "drop")
      throw new Error(
        "a paused container cannot drop its connections: it holds them",
      );
    await ask(
      api,
      `/containers/${container}/${mode === "forward" ? "unpause" : "pause"}`,
      undefined,
      /is not paused|is already paused/,
    );
  },
});

// `aliases`: the names the other containers know this one by on that network (its service name): a container put back without them is there
// and cannot be found.
export const networkSwitch = (
  api: DockerApi,
  o: { container: string; network: string; aliases: string[] },
): Switch => ({
  async setMode(mode) {
    if (mode === "forward")
      await ask(
        api,
        `/networks/${o.network}/connect`,
        { Container: o.container, EndpointConfig: { Aliases: o.aliases } },
        /already exists in network/,
      );
    else
      await ask(
        api,
        `/networks/${o.network}/disconnect`,
        { Container: o.container, Force: true },
        /is not connected to/,
      );
  },
});
