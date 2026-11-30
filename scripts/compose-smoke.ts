// The acceptance of the compose stack (it needs Docker, so it is a script and not a part of `bun test`): build the image, start the system with
// three replicas from nothing, and see it work as one service: three processes with three names, one bet sent to all three at once applied once,
// a command taken from the queue, the events on the events queue, and a second start that migrates nothing.
// It runs as a compose project of its own, on ports it finds free, with passwords made for the run, and removes everything when it ends:
// a stack that is already up for development is not touched.
// Usage: bun scripts/compose-smoke.ts        (KEEP=1 leaves the stack up, to look at it)
import {
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";

const PROJECT = "wagering-smoke";
const REPLICAS = 3;
const ROOT = new URL("..", import.meta.url).pathname;

const random = () => crypto.randomUUID().replaceAll("-", "");
const fail = (message: string): never => {
  throw new Error(message);
};

// A host port nobody listens on, and a run of them side by side for the replicas.
function isFree(port: number): boolean {
  try {
    Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } }).stop(true);
    return true;
  } catch {
    return false;
  }
}
function freeRange(length: number): number {
  for (let start = 18080; start < 60000; start += length) {
    if (Array.from({ length }, (_, i) => start + i).every(isFree)) return start;
  }
  return fail("no free range of ports for the replicas");
}
function freePort(): number {
  for (let port = 24566; port < 60000; port++) if (isFree(port)) return port;
  return fail("no free port for LocalStack");
}

const appPorts = freeRange(10);
const localstackPort = freePort();
const env = {
  ...process.env,
  POSTGRES_PASSWORD: `owner-${random()}`,
  APP_DB_PASSWORD: `app-${random()}`,
  APP_PORTS: `${appPorts}-${appPorts + 9}`,
  LOCALSTACK_PORT: String(localstackPort),
};

async function compose(
  args: string[],
  o: { quiet?: boolean } = {},
): Promise<string> {
  const proc = Bun.spawn(["docker", "compose", "-p", PROJECT, ...args], {
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    fail(`docker compose ${args.join(" ")} exited ${code}:\n${out}${err}`);
  if (!o.quiet) console.log(`ok   docker compose ${args.join(" ")}`);
  return out;
}

const check = (what: string, ok: boolean, detail: unknown = "") => {
  if (!ok)
    fail(
      `${what}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
    );
  console.log(`ok   ${what}`);
};
async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
    await Bun.sleep(250);
  }
}
const json = async (res: Response) => ({
  status: res.status,
  body: (await res.json()) as any,
});
const post = (
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(json);
const get = (base: string, path: string) => fetch(`${base}${path}`).then(json);

async function smoke(): Promise<void> {
  await compose(["down", "-v", "--remove-orphans"], { quiet: true }); // what an earlier run that died may have left
  await compose([
    "up",
    "-d",
    "--build",
    "--scale",
    `app=${REPLICAS}`,
    "--wait",
  ]);

  const bases: string[] = [];
  for (let index = 1; index <= REPLICAS; index++)
    bases.push(
      `http://127.0.0.1:${(await compose(["port", "--index", String(index), "app", "3000"], { quiet: true })).trim().split(":").pop()}`,
    );
  const lives = await Promise.all(
    bases.map((base) => get(base, "/health/live")),
  );
  check(
    "three replicas answer, each with a name of its own",
    new Set(lives.map((l) => l.body.instanceId)).size === REPLICAS &&
      lives.every((l) => l.status === 200),
    lives,
  );
  const readies = await Promise.all(
    bases.map((base) => get(base, "/health/ready")),
  );
  check(
    "each one is ready: Postgres, the queues and the breaker",
    readies.every((r) => r.status === 200),
    readies,
  );

  const playerId = crypto.randomUUID();
  const wallet = await post(bases[0]!, "/wallets", {
    playerId,
    initialBalance: { amount: "100.00", currency: "BRL" },
  });
  check("a wallet is opened with 100.00", wallet.status === 201, wallet);
  const walletId = wallet.body.id as string;
  const body = (externalTransactionId: string, amount: string) => ({
    providerId: "provider-a",
    externalTransactionId,
    playerId,
    walletId,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount, currency: "BRL" },
  });

  const run = random().slice(0, 12);
  const first = body(`smoke-${run}-http`, "10.00");
  const answers = await Promise.all(
    bases.map((base) =>
      post(base, "/wagering/transactions", first, {
        "idempotency-key": `provider-a:${first.externalTransactionId}`,
      }),
    ),
  );
  check(
    "the same bet sent to the three replicas at once is applied once: one 201 and two replays",
    JSON.stringify(answers.map((a) => a.status).sort()) === "[200,200,201]",
    answers,
  );
  check(
    "the three answers are of one transaction",
    new Set(answers.map((a) => a.body.transactionId)).size === 1,
    answers,
  );
  const httpTransaction = answers[0]!.body.transactionId as string;

  const sqs = new SQSClient({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${localstackPort}`,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  const queue = (name: string) =>
    `http://127.0.0.1:${localstackPort}/000000000000/${name}`;
  const second = body(`smoke-${run}-sqs`, "5.00");
  const messageId = `msg-${random()}`;
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queue("wager-transactions.fifo"),
      MessageGroupId: walletId,
      MessageDeduplicationId: messageId,
      MessageBody: JSON.stringify({
        messageId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          ...second,
          idempotencyKey: `provider-a:${second.externalTransactionId}`,
        },
      }),
    }),
  );
  const fromQueue = await until(
    "the command of the queue to be applied",
    async () => {
      const found = await get(
        bases[1]!,
        `/providers/provider-a/wagering/transactions/${second.externalTransactionId}`,
      );
      return found.status === 200 && found.body.status === "PROCESSED" && found;
    },
  );
  check("a command sent to the queue is applied", true);
  const balance = await get(bases[2]!, `/wallets/${walletId}`);
  check(
    "the balance is 85.00 on any replica: 100.00, less 10.00 once, less 5.00",
    balance.body.balance?.amount === "85.00",
    balance,
  );

  // Every event of the two bets must reach the events queue: what was processed, and what it did to the balance.
  const wanted = new Set(
    [httpTransaction, fromQueue.body.transactionId as string].flatMap((id) => [
      `WagerTransactionProcessed:${id}`,
      `WalletBalanceChanged:${id}`,
    ]),
  );
  const seen = new Set<string>();
  await until("the events of both bets on the events queue", async () => {
    const received = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queue("wager-events.fifo"),
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
      }),
    );
    const messages = received.Messages ?? [];
    for (const message of messages) {
      const event = JSON.parse(message.Body!) as {
        eventType: string;
        data: { transactionId?: string };
      };
      seen.add(`${event.eventType}:${event.data.transactionId}`);
    }
    if (messages.length > 0)
      await sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: queue("wager-events.fifo"),
          Entries: messages.map((m, i) => ({
            Id: String(i),
            ReceiptHandle: m.ReceiptHandle!,
          })),
        }),
      );
    return [...wanted].every((event) => seen.has(event));
  });
  check("the events of both bets are on the events queue", true);
  sqs.destroy();

  const before = await compose(["logs", "--no-log-prefix", "migrate"], {
    quiet: true,
  });
  check(
    "the first start applied the migrations",
    /0005/.test(before) && !before.includes("nothing to apply"),
    before,
  );
  await compose(["up", "-d", "--scale", `app=${REPLICAS}`, "--wait"]);
  const after = await compose(["logs", "--no-log-prefix", "migrate"], {
    quiet: true,
  });
  check(
    "a second start migrates nothing",
    after.includes("nothing to apply"),
    after,
  );
  const again = await get(bases[0]!, `/wallets/${walletId}`);
  check(
    "and the data is still there",
    again.body.balance?.amount === "85.00",
    again,
  );
}

let failed = false;
try {
  await smoke();
  console.log("\ncompose smoke: passed");
} catch (error) {
  failed = true;
  console.error(
    `\ncompose smoke: FAILED\n${error instanceof Error ? error.message : String(error)}`,
  );
  console.error(
    await compose(["logs", "--tail", "60"], { quiet: true }).catch(
      (e) => `(no logs: ${e})`,
    ),
  );
} finally {
  if (process.env.KEEP !== "1")
    await compose(["down", "-v", "--remove-orphans"], { quiet: true }).catch(
      (e) => console.error(String(e)),
    );
}
process.exit(failed ? 1 : 0);
