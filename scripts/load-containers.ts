// The load test with everything in containers (docker-compose.load.yml): the service, PostgreSQL, the queue and the load generator on one
// Docker network, so that nothing of what is measured crosses from the host into Docker's virtual machine, and with no proxy in front of
// anything. It builds the two images, starts the system from nothing as a compose project of its own, runs the load inside it, copies the
// report out, and removes everything, whatever happened.
// Usage: bun run test:load:containers [-- --profile smoke|full] [--out docs/LOAD-TEST.md]      (KEEP=1 leaves the stack up, to look at it)
import { copyFileSync, mkdirSync } from "node:fs";
import { arch, cpus, release, type as osType } from "node:os";
import { dirname, join, resolve } from "node:path";
import { changesTheRun, runCommand } from "../test/load/lib/env-capture";
import { keepAwake } from "../test/load/lib/keep-awake";

const PROJECT = "wagering-load";
const FILE = "docker-compose.load.yml";
const ROOT = new URL("..", import.meta.url).pathname;

function parse(argv: string[]): { profile: "smoke" | "full"; out: string } {
  const args = argv.filter((a) => a !== "--");
  const cfg = { profile: "full" as "smoke" | "full", out: "docs/LOAD-TEST.md" };
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1];
    if (args[i] === "--profile" && (value === "smoke" || value === "full"))
      cfg.profile = value;
    else if (args[i] === "--out" && value !== undefined) cfg.out = value;
    else
      throw new Error(
        `usage: bun run test:load:containers [-- --profile smoke|full] [--out docs/LOAD-TEST.md] (got ${args[i]}${value === undefined ? "" : ` ${value}`})`,
      );
    i++;
  }
  return cfg;
}

const random = () => crypto.randomUUID().replaceAll("-", "");
const one = async (cmd: string[]) => (await runCommand(cmd))?.trim() ?? "";

async function main(): Promise<number> {
  const cfg = parse(process.argv.slice(2));
  keepAwake(); // twenty minutes with nobody at the machine: a laptop on battery sleeps in the middle of that
  const outDir = resolve(ROOT, "load-results", "containers");
  mkdirSync(outDir, { recursive: true });
  const env = {
    ...process.env,
    POSTGRES_PASSWORD: `owner-${random()}`,
    APP_DB_PASSWORD: `app-${random()}`,
    LOAD_OUT: outDir,
    LOAD_PROFILE: cfg.profile,
    // what the container cannot find out: it has no repository and no docker command
    LOAD_GIT_SHA: await one(["git", "-C", ROOT, "rev-parse", "HEAD"]),
    LOAD_GIT_DIRTY: String(
      (await one(["git", "-C", ROOT, "status", "--porcelain"]))
        .split("\n")
        .some(changesTheRun),
    ),
    LOAD_DOCKER_VERSION: await one(["docker", "--version"]),
    LOAD_HOST: `${cpus()[0]?.model ?? "unknown"}, ${cpus().length} núcleos, ${osType()} ${release()} ${arch()}`,
  };
  const compose = async (
    args: string[],
    o: { show?: boolean; allowFailure?: boolean } = {},
  ): Promise<number> => {
    const proc = Bun.spawn(
      ["docker", "compose", "-p", PROJECT, "-f", FILE, ...args],
      {
        cwd: ROOT,
        env,
        stdout: o.show ? "inherit" : "pipe",
        stderr: o.show ? "inherit" : "pipe",
      },
    );
    const [out, err, code] = await Promise.all([
      o.show ? "" : new Response(proc.stdout as ReadableStream).text(),
      o.show ? "" : new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    if (code !== 0 && !o.allowFailure)
      throw new Error(
        `docker compose ${args.join(" ")} exited ${code}:\n${out}${err}`,
      );
    if (!o.show) console.log(`ok   docker compose ${args.join(" ")}`);
    return code;
  };

  let code = 2;
  try {
    await compose(["down", "-v", "--remove-orphans"]); // what an earlier run that died may have left
    await compose(["--profile", "loadgen", "build"]);
    await compose(["up", "-d", "--wait"]);
    console.log(
      `the load runs inside the network of the stack (profile ${cfg.profile}); the report comes at the end`,
    );
    // --no-deps: the system is up and was waited for; `run` would otherwise start it again its own way
    code = await compose(
      ["--profile", "loadgen", "run", "--rm", "--no-deps", "loadgen"],
      { show: true, allowFailure: true },
    );
    if (code === 0 || code === 1) {
      // 1 is an invalid run: its report says why, and is worth reading
      const out = resolve(ROOT, cfg.out);
      mkdirSync(dirname(out), { recursive: true });
      copyFileSync(join(outDir, "LOAD-TEST.md"), out);
      console.log(
        `report: ${cfg.out}\nresults: ${join("load-results", "containers")}`,
      );
    } else {
      await compose(["logs", "--tail", "40", "app"], {
        show: true,
        allowFailure: true,
      });
    }
  } finally {
    if (process.env.KEEP !== "1")
      await compose(
        ["--profile", "loadgen", "down", "-v", "--remove-orphans"],
        { allowFailure: true },
      );
  }
  return code;
}

process.exit(
  await main().catch(
    (error) => (
      console.error(error instanceof Error ? error.message : error),
      2
    ),
  ),
);
