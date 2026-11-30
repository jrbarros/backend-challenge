// Run by suite-setup.test.ts as its own `bun test`: the suite must boot once, on first use, with the chaos proxies, and the end of the file must stop it.
// Not a *.test.ts file: a plain `bun test` must not run it.
import { expect, test } from "bun:test";
import { useChaosSuite } from "../../chaos/_chaos";
import { sqlFilesRunner } from "../suite-database";
import { FIXTURE_MIGRATIONS } from "./ledger-seed";

const suite = useChaosSuite({
  entry: new URL("./echo-app.ts", import.meta.url).pathname,
  migrationsDir: FIXTURE_MIGRATIONS,
  migrate: sqlFilesRunner(FIXTURE_MIGRATIONS),
  instances: 2,
});

test("the suite boots once, when first used", async () => {
  const first = await suite();
  expect(await suite()).toBe(first);
  const ports = first.proxies
    ? [first.proxies.pg.port, first.proxies.sqs.port]
    : [];
  console.log(
    `PROBE ${JSON.stringify({ db: first.db.name, pids: first.cluster.instances.map((i) => i.pid), ports, appName: first.env.PGAPPNAME })}`,
  );
});
