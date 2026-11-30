import { expect, test } from "bun:test";
import { type DockerApi, networkSwitch, pauseSwitch } from "./docker-faults";

// The Engine API as a list of what was asked of it, answering what the test says.
function fakeApi(
  answers: Record<string, { status: number; text?: string }> = {},
) {
  const calls: { path: string; body?: unknown }[] = [];
  const api: DockerApi = {
    async post(path, body) {
      calls.push(body === undefined ? { path } : { path, body });
      const answer = answers[path] ?? { status: 204 };
      return { status: answer.status, text: answer.text ?? "" };
    },
  };
  return { api, calls };
}

test("a pause switch pauses the container to stop it answering and unpauses it to let it answer again", async () => {
  const { api, calls } = fakeApi();
  const postgres = pauseSwitch(api, "load-postgres-1");
  await postgres.setMode("blackhole");
  await postgres.setMode("forward");
  expect(calls).toEqual([
    { path: "/containers/load-postgres-1/pause" },
    { path: "/containers/load-postgres-1/unpause" },
  ]);
});

test("a pause switch that is asked for what is already so does not fail: the restore runs in a finally, whatever happened before", async () => {
  const already = fakeApi({
    "/containers/pg/unpause": {
      status: 500,
      text: '{"message":"Container abc is not paused"}',
    },
    "/containers/pg/pause": {
      status: 409,
      text: '{"message":"Container abc is already paused"}',
    },
  });
  const postgres = pauseSwitch(already.api, "pg");
  await postgres.setMode("forward");
  await postgres.setMode("blackhole");
  expect(already.calls).toHaveLength(2);
});

test("a pause switch says what Docker said when it refuses for another reason, and has no way to drop connections", async () => {
  const gone = fakeApi({
    "/containers/pg/pause": {
      status: 404,
      text: '{"message":"No such container: pg"}',
    },
  });
  await expect(
    Promise.resolve(pauseSwitch(gone.api, "pg").setMode("blackhole")),
  ).rejects.toThrow(/pause.*404.*No such container: pg/);
  await expect(
    Promise.resolve(pauseSwitch(fakeApi().api, "pg").setMode("drop")),
  ).rejects.toThrow(/cannot drop/);
});

test("a network switch takes the container off the network to cut it, and puts it back under the name the others know it by", async () => {
  const { api, calls } = fakeApi({
    "/networks/load/disconnect": { status: 200 },
    "/networks/load/connect": { status: 200 },
  });
  const queue = networkSwitch(api, {
    container: "load-localstack-1",
    network: "load",
    aliases: ["localstack"],
  });
  await queue.setMode("drop");
  await queue.setMode("forward");
  expect(calls).toEqual([
    {
      path: "/networks/load/disconnect",
      body: { Container: "load-localstack-1", Force: true },
    },
    {
      path: "/networks/load/connect",
      body: {
        Container: "load-localstack-1",
        EndpointConfig: { Aliases: ["localstack"] },
      },
    },
  ]);
});

test("a network switch that is asked for what is already so does not fail, and says what Docker said otherwise", async () => {
  const already = fakeApi({
    "/networks/load/connect": {
      status: 403,
      text: '{"message":"endpoint with name load-localstack-1 already exists in network load"}',
    },
    "/networks/load/disconnect": {
      status: 500,
      text: '{"message":"container abc is not connected to network load"}',
    },
  });
  const queue = networkSwitch(already.api, {
    container: "c",
    network: "load",
    aliases: ["localstack"],
  });
  await queue.setMode("forward");
  await queue.setMode("drop");
  expect(already.calls).toHaveLength(2);
  const refused = fakeApi({
    "/networks/nope/disconnect": {
      status: 404,
      text: '{"message":"network nope not found"}',
    },
  });
  await expect(
    Promise.resolve(
      networkSwitch(refused.api, {
        container: "c",
        network: "nope",
        aliases: [],
      }).setMode("drop"),
    ),
  ).rejects.toThrow(/disconnect.*404.*network nope not found/);
});
