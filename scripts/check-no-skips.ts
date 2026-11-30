// `bun run test:all`: the whole suite with every capability on, in the two stages of `bun run test` (the files that run a consumer inside the
// test process have a process of their own), and a verdict in numbers. One skipped test fails it like one failed test: a test that did not run
// has proved nothing, and a capability that was never switched on is how that happens without anybody noticing.
// Usage: bun scripts/check-no-skips.ts [test paths...]   (with paths: one stage, those paths only)
export interface Summary {
  pass: number;
  skip: number;
  fail: number;
}

// The summary of `bun test`: one line each for pass, skip (only when there is one) and fail. No summary means the run did not finish.
export function parseSummary(output: string): Summary {
  const count = (word: string): number | undefined => {
    const found = [
      ...output.matchAll(new RegExp(`^\\s*(\\d+) ${word}\\s*$`, "gm")),
    ].at(-1);
    return found ? Number(found[1]) : undefined;
  };
  const [pass, fail] = [count("pass"), count("fail")];
  if (pass === undefined || fail === undefined)
    throw new Error("no test summary in the output: the run did not finish");
  return { pass, skip: count("skip") ?? 0, fail };
}

async function stage(
  name: string,
  args: string[],
): Promise<Summary & { exitCode: number }> {
  console.log(`\n== ${name}: bun test ${args.join(" ")}`);
  const proc = Bun.spawn([process.execPath, "test", ...args], {
    env: { ...process.env, CAPS: "all" },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      output += text;
      process.stdout.write(text);
    }
  };
  await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  return { ...parseSummary(output), exitCode: await proc.exited };
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  const inProcess = [...new Bun.Glob("test/**/*.inproc.ts").scanSync(".")]
    .sort()
    .map((file) => `./${file}`);
  const stages =
    paths.length > 0
      ? [await stage("the paths given", ["--timeout", "30000", ...paths])]
      : [
          await stage("the suite", ["--timeout", "30000"]),
          await stage("the in-process files", [
            "--timeout",
            "120000",
            ...inProcess,
          ]),
        ];
  const total = stages.reduce(
    (sum, s) => ({
      pass: sum.pass + s.pass,
      skip: sum.skip + s.skip,
      fail: sum.fail + s.fail,
    }),
    { pass: 0, skip: 0, fail: 0 },
  );
  const clean =
    total.skip === 0 &&
    total.fail === 0 &&
    stages.every((s) => s.exitCode === 0);
  console.log(
    `\n== ${total.pass} pass, ${total.skip} skip, ${total.fail} fail: ${clean ? "nothing skipped, nothing failed" : "NOT CLEAN"}`,
  );
  process.exit(clean ? 0 : 1);
}
