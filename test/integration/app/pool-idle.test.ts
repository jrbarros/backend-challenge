// Experiment E6 of the design for the service's own door to the database (test/integration/orm-dead-connections.test.ts shows it for the bare
// ORM): a pooled client that dies while it is idle. A `pg` pool with no listener for that error takes the whole process down with it, and
// nothing a request does would show it, because no request is running. Here it must be nothing: no uncaught error, and the next query served.
import { expect } from "bun:test";
import { useAppDb } from "../../support/app-db";
import { needs } from "../../support/caps";
import { pollUntil } from "../../support/poll";

const APP_NAME = "pool-idle-test"; // the backends of this test's Database say their name, so only they are killed
const app = useAppDb({ poolMax: 2, applicationName: APP_NAME });

needs("pool")(
  "a pooled client that dies while idle does not take the process down, and the next query is served at once",
  async () => {
    const { db, owner, name } = await app();
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => void uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    try {
      await db.query("select 1"); // the pool now holds an idle client
      const idle = `from pg_stat_activity where datname = $1 and application_name = $2 and state = 'idle'`;
      await pollUntil(
        async () =>
          (await owner.query(`select pid ${idle}`, [name, APP_NAME])).length >=
          1,
        {
          timeoutMs: 5_000,
          intervalMs: 20,
          description: "an idle backend of the pool",
        },
      );
      expect(
        (
          await owner.query(`select pg_terminate_backend(pid) ${idle}`, [
            name,
            APP_NAME,
          ])
        ).length,
      ).toBeGreaterThan(0);
      await Bun.sleep(1_000); // the one sleep: what is under test is that nothing happens, and there is nothing to poll for
      expect(uncaught).toEqual([]);
      const started = performance.now();
      expect(await db.query<{ two: number }>("select 2 as two")).toEqual([
        { two: 2 },
      ]);
      expect(performance.now() - started).toBeLessThan(3_000);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
    }
  },
  30_000,
);
