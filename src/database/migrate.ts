// Command line of the runner: `bun src/database/migrate.ts up` or `down [n|all]`, with the owner's DATABASE_URL in the environment.
// `--dir <path>` points it at another directory of migrations (the tests do). APP_DB_PASSWORD, when set, is the password of the runtime role.
// Exit 0 on success, 1 on any failure with the reason on stderr.
import { migrate } from "./migrator";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const args = process.argv.slice(2);
const dirAt = args.indexOf("--dir");
const dir = dirAt >= 0 ? args.splice(dirAt, 2)[1] : undefined;
const [direction, stepsArg] = args;
if (direction !== "up" && direction !== "down")
  fail("usage: bun src/database/migrate.ts up | down [n|all] [--dir <path>]");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail("DATABASE_URL is not set");
const steps =
  stepsArg === undefined
    ? undefined
    : stepsArg === "all"
      ? "all"
      : Number(stepsArg);
if (typeof steps === "number" && !(Number.isInteger(steps) && steps > 0))
  fail(`"${stepsArg}" is not a number of steps`);

try {
  const done = await migrate({
    databaseUrl: databaseUrl!,
    direction: direction as "up" | "down",
    steps,
    dir,
    appRolePassword: process.env.APP_DB_PASSWORD,
    log: console.log,
  });
  if (!done.applied.length && !done.reverted.length)
    console.log("nothing to apply");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
