// bun run test:load [--profile smoke|full] [--out docs/LOAD-TEST.md] [--results-dir load-results]
//                   [--stub [--stub-corrupt]] [--urls http://a,http://b --database-url postgres://...]
// Runs the phases of TEST-DESIGN section 9 against a system, compares its database with what the client was told, and writes the report
// (Markdown, and a JSON twin). Exit code 0: a valid run. 1: an invalid one (a divergence, or errors). 2: it could not run.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bootSuite, FAST_TIMINGS, type Suite } from "../concurrency/_setup";
import { ApiClient } from "../support/api-client";
import { waitForPg } from "../support/compose-wait";
import { openFixtureDatabase } from "../support/fixtures/ledger-seed";
import { OutcomeLedger } from "../support/outcome-ledger";
import { connectSql, type SqlClient } from "../support/sql";
import type { QueueSet } from "../support/sqs-harness";
import {
  dockerApi,
  networkSwitch,
  pauseSwitch,
  type Switch,
} from "./lib/docker-faults";
import { captureEnvironment, knownFromEnv } from "./lib/env-capture";
import {
  newContext,
  runPhase,
  type PhaseResult,
  type Scenario,
} from "./lib/phases";
import {
  type InfraReport,
  type LoadResult,
  type PhaseReport,
  renderReport,
} from "./lib/report";
import { reconcileRun } from "./lib/reconcile";
import { duplicateBurst } from "./lib/scenarios/duplicate-burst";
import { hotWallet } from "./lib/scenarios/hot-wallet";
import { manyWallets } from "./lib/scenarios/many-wallets";
import { mixed } from "./lib/scenarios/mixed";
import { runOutboxLag } from "./lib/scenarios/outbox-lag";
import { runPgPause } from "./lib/scenarios/pg-pause";
import { runSqsOutage } from "./lib/scenarios/sqs-outage";
import { runSqsPath } from "./lib/scenarios/sqs-path";
import { keepAwake } from "./lib/keep-awake";
import { settleUnknown, type Unsettled } from "./lib/settle";
import { STALL_LIMIT_MS, watchForStalls } from "./lib/stall-watch";
import { type MetricSeries, MetricsScraper } from "./lib/scrape";
import { startStubServer } from "./stub-server";

export interface InfraTargets {
  queues: QueueSet;
  sqsProxy: Switch;
  pgProxy: Switch;
}
export interface LoadConfig {
  profile: "smoke" | "full";
  outPath: string;
  resultsDir: string;
  stub: boolean;
  stubCorrupt: boolean;
  stubLostAnswer?: boolean; // the stub applies one request and answers 503 for it
  baseUrls?: string[]; // the app, when it is not the stub
  databaseUrl?: string;
  entry?: string; // the entry of the app when it is not at src/main.ts
  queues?: QueueSet; // the queues of a system that was started elsewhere (with baseUrls and databaseUrl)
  dockerFaults?: { postgres: string; queue: string; network: string }; // the containers L-7 and L-8 act on, and the network they share
  infra?: InfraTargets; // what L-5 to L-8 need; without it they are not run
  note?: string; // one more sentence for the method section of the report: what the caller knows about the system it started
}

// The suite of the specs shortens the waits of the app (the polls of the outbox, of the pending transactions and of SQS) so that a spec does not
// sit through them. A load run measures the service as it ships: the same variables, empty, which the configuration reads as not set.
export const SHIPPED_TIMINGS: Record<string, string> = Object.fromEntries(
  Object.keys(FAST_TIMINGS).map((name) => [name, ""]),
);

const USAGE =
  "usage: bun run test:load [--profile smoke|full] [--out docs/LOAD-TEST.md] [--results-dir load-results] [--stub [--stub-corrupt] [--stub-lost-answer]] [--urls http://a,http://b --database-url postgres://... [--queues commands,dlq,events --docker-faults pg-container,queue-container,network]] [--entry src/main.ts]";

export function parseArgs(argv: string[]): LoadConfig {
  const cfg: LoadConfig = {
    profile: "full",
    outPath: "docs/LOAD-TEST.md",
    resultsDir: "load-results",
    stub: false,
    stubCorrupt: false,
  };
  const args = argv.filter((a) => a !== "--"); // `bun run test:load -- --profile smoke` hands the -- on
  const value = (i: number): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--"))
      throw new Error(`${args[i]} needs a value`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--profile": {
        const v = value(i++);
        if (v !== "smoke" && v !== "full")
          throw new Error(`profile must be smoke or full, got "${v}"`);
        cfg.profile = v;
        break;
      }
      case "--out":
        cfg.outPath = value(i++);
        break;
      case "--results-dir":
        cfg.resultsDir = value(i++);
        break;
      case "--entry":
        cfg.entry = value(i++);
        break;
      case "--stub":
        cfg.stub = true;
        break;
      case "--stub-corrupt":
        cfg.stubCorrupt = true;
        break;
      case "--stub-lost-answer":
        cfg.stubLostAnswer = true;
        break;
      case "--urls":
        cfg.baseUrls = value(i++)
          .split(",")
          .map((u) => {
            try {
              new URL(u);
            } catch {
              throw new Error(`"${u}" is not a URL`);
            }
            return u.replace(/\/$/, "");
          });
        break;
      case "--database-url":
        cfg.databaseUrl = value(i++);
        break;
      case "--queues": {
        const urls = value(i++).split(",");
        if (urls.length !== 3)
          throw new Error("--queues takes three urls: commands,dlq,events");
        for (const u of urls) {
          try {
            new URL(u);
          } catch {
            throw new Error(`"${u}" is not a URL`);
          }
        }
        cfg.queues = { commands: urls[0]!, dlq: urls[1]!, events: urls[2]! };
        break;
      }
      case "--docker-faults": {
        const names = value(i++).split(",");
        if (names.length !== 3 || names.some((n) => n === ""))
          throw new Error(
            "--docker-faults takes three names: the Postgres container, the queue container, their network",
          );
        cfg.dockerFaults = {
          postgres: names[0]!,
          queue: names[1]!,
          network: names[2]!,
        };
        break;
      }
      default:
        throw new Error(`unknown flag ${args[i]}`);
    }
  }
  if (cfg.stubCorrupt && !cfg.stub)
    throw new Error("--stub-corrupt needs --stub");
  if (cfg.stubLostAnswer && !cfg.stub)
    throw new Error("--stub-lost-answer needs --stub");
  if (cfg.stub && (cfg.baseUrls || cfg.databaseUrl))
    throw new Error("either --stub or --urls with --database-url, not both");
  if ((cfg.baseUrls === undefined) !== (cfg.databaseUrl === undefined))
    throw new Error("--urls and --database-url go together");
  if (cfg.queues && !cfg.baseUrls)
    throw new Error(
      "--queues needs --urls: they are the queues of a system that is already running",
    );
  if (cfg.dockerFaults && !cfg.queues)
    throw new Error("--docker-faults needs --queues: L-5 to L-8 need both");
  return cfg;
}

export type Load =
  | { mode: "open"; ratePerSec: number }
  | { mode: "closed"; concurrency: number };
export interface PhaseSpec {
  name: string;
  scenario: () => Scenario;
  load: (saturation: number) => Load; // saturation: the best throughput of the closed phases of L-1 so far, NaN until there is one
  timing: { warmupMs: number; steadyMs: number; cooldownMs: number };
  measuresSaturation?: boolean;
}
export const paramsOf = (load: Load): string =>
  load.mode === "closed"
    ? `${load.concurrency} usuários`
    : `${load.ratePerSec} req/s`;

const closed = (concurrency: number) => (): Load => ({
  mode: "closed",
  concurrency,
});
const shareOfSaturation =
  (share: number) =>
  (saturation: number): Load => ({
    mode: "open",
    ratePerSec: Number.isFinite(saturation)
      ? Math.max(1, Math.floor(share * saturation))
      : 1,
  });
const SMOKE = { warmupMs: 1_000, steadyMs: 3_000, cooldownMs: 1_000 };
const FULL = { warmupMs: 10_000, steadyMs: 60_000, cooldownMs: 5_000 };
const SEED = 42;
const OUTBOX_QUIET_MS = 180_000; // what a phase is given to leave the outbox up to date before the next one starts

// shortcut: the plan is data in this file; a profile of another shape (a soak, a spike) is another list here, not an option.
export function profilePlan(profile: "smoke" | "full"): PhaseSpec[] {
  if (profile === "smoke") {
    const timing = SMOKE;
    return [
      {
        name: "L-1 muitas wallets (fechado)",
        scenario: () => manyWallets(),
        load: closed(8),
        timing,
      },
      {
        name: "L-1 muitas wallets (aberto)",
        scenario: () => manyWallets(),
        load: () => ({ mode: "open", ratePerSec: 100 }),
        timing,
      }, // fixed: a smoke run does not search for the saturation
      {
        name: "L-2 wallet quente",
        scenario: () => hotWallet(),
        load: closed(8),
        timing,
      },
      {
        name: "L-3 rajada de duplicatas",
        scenario: () => duplicateBurst({ burst: 50, hotKey: false }),
        load: closed(8),
        timing,
      },
      {
        name: "L-4 mix com replays e conflitos",
        scenario: () => mixed(),
        load: closed(8),
        timing,
      },
    ];
  }
  const timing = FULL;
  return [
    {
      name: "L-1 muitas wallets, fechado 8",
      scenario: () => manyWallets(),
      load: closed(8),
      timing,
      measuresSaturation: true,
    },
    {
      name: "L-1 muitas wallets, fechado 32",
      scenario: () => manyWallets(),
      load: closed(32),
      timing,
      measuresSaturation: true,
    },
    {
      name: "L-1 muitas wallets, fechado 128",
      scenario: () => manyWallets(),
      load: closed(128),
      timing,
      measuresSaturation: true,
    },
    {
      name: "L-1 muitas wallets, aberto a 60% da saturação",
      scenario: () => manyWallets(),
      load: shareOfSaturation(0.6),
      timing,
    },
    {
      name: "L-1 muitas wallets, aberto a 80% da saturação",
      scenario: () => manyWallets(),
      load: shareOfSaturation(0.8),
      timing,
    },
    {
      name: "L-2 wallet quente",
      scenario: () => hotWallet(),
      load: closed(24),
      timing,
    },
    {
      name: "L-2 wallet quente (90%)",
      scenario: () => hotWallet({ share: 0.9 }),
      load: closed(24),
      timing,
    },
    {
      name: "L-3 rajada de 50 em várias chaves",
      scenario: () => duplicateBurst({ burst: 50, hotKey: false }),
      load: closed(24),
      timing,
    },
    {
      name: "L-3 rajada de 200 em várias chaves",
      scenario: () => duplicateBurst({ burst: 200, hotKey: false }),
      load: closed(24),
      timing,
    },
    {
      name: "L-3 rajada de 200 numa chave quente",
      scenario: () => duplicateBurst({ burst: 200, hotKey: true }),
      load: closed(24),
      timing,
    },
    {
      name: "L-4 mix com replays e conflitos",
      scenario: () => mixed(),
      load: closed(24),
      timing,
    },
  ];
}

interface Target {
  kind: "app" | "stub";
  baseUrls: string[];
  sql: SqlClient;
  beforeReconcile(): Promise<void>; // the stub writes what it holds into the database that is reconciled
  close(): Promise<void>;
}
async function openTarget(cfg: LoadConfig): Promise<Target> {
  if (!cfg.stub) {
    const sql = connectSql(cfg.databaseUrl!);
    return {
      kind: "app",
      baseUrls: cfg.baseUrls!,
      sql,
      beforeReconcile: async () => {},
      close: () => sql.close(),
    };
  }
  await waitForPg();
  // 5 ms of latency: the numbers the generator reports must be about that, and a stub with none is 27 thousand requests a second and a database to match
  const stub = await startStubServer({
    latencyMs: 5,
    duplicateEffectAt: cfg.stubCorrupt ? 25 : undefined,
    lostAnswerAt: cfg.stubLostAnswer ? 25 : undefined,
  });
  try {
    const db = await openFixtureDatabase();
    return {
      kind: "stub",
      baseUrls: [stub.baseUrl],
      sql: db.sql,
      beforeReconcile: () => stub.persist(db.sql),
      close: async () => void (await stub.close(), await db.drop()),
    };
  } catch (error) {
    await stub.close();
    throw error;
  }
}

// What the report needs of a phase that the phase itself does not carry: its name in the plan, the load in words, the real warm-up and cool-down.
export const phaseReport = (
  result: PhaseResult,
  name: string,
  load: Load,
  timing: PhaseSpec["timing"],
  server: PhaseReport["server"],
): PhaseReport => ({
  ...result,
  name,
  params: paramsOf(load),
  warmupMs: timing.warmupMs,
  cooldownMs: timing.cooldownMs,
  server,
});
// A run is valid when the database is what the client was told and no phase had an error: a 503 and a 422 are answers, not errors.
export const isValidRun = (
  reconciliation: { ok: boolean },
  phases: { errorRate: number }[],
  stalledMs = 0,
): boolean =>
  reconciliation.ok &&
  phases.every((p) => p.errorRate === 0) &&
  stalledMs < STALL_LIMIT_MS;
// The open phases are a share of what the closed ones showed the system keeps up with: the best throughput among the closed phases in which
// the outbox was never more than a few seconds behind. A closed loop goes faster than that for a while, by leaving the events for later, and
// a rate taken from there is one the system does not sustain: an open loop at 80% of it queues without end. When no phase kept up, the best
// of all; NaN until something was measured.
const KEPT_UP_LAG_S = 5;
export function sustainableSaturation(
  measured: { throughputOk: number; maxOutboxLagS: number }[],
): number {
  if (measured.length === 0) return Number.NaN;
  const keptUp = measured.filter((m) => !(m.maxOutboxLagS > KEPT_UP_LAG_S)); // a lag that was not reported counts as kept up
  return Math.max(
    ...(keptUp.length > 0 ? keptUp : measured).map((m) => m.throughputOk),
  );
}
// What the system said during one phase: how much the lock timeouts grew, and the worst lag of the outbox it saw.
export const serverNumbers = (
  before: MetricSeries,
  after: MetricSeries,
): PhaseReport["server"] => ({
  lockConflicts:
    after.last("wallet_lock_timeouts_total") -
    before.last("wallet_lock_timeouts_total"),
  maxOutboxLagS: after.max("outbox_lag_seconds"),
});

const jsonPathFor = (cfg: LoadConfig, startedAt: string) =>
  join(
    cfg.resultsDir,
    `${startedAt.replace(/[:.]/g, "-")}-${cfg.profile}.json`,
  );

export async function runLoad(cfg: LoadConfig): Promise<LoadResult> {
  if (cfg.stub === (cfg.baseUrls !== undefined))
    throw new Error(
      "give the stub (stub: true) or the app (baseUrls and databaseUrl), one of the two",
    );
  const startedAt = new Date().toISOString();
  const stalls = watchForStalls(); // a run that was stopped in the middle (the machine slept) is not a run
  const target = await openTarget(cfg);
  try {
    const apis = target.baseUrls.map((url) => new ApiClient(url));
    const metricsUrls = target.baseUrls.map((url) => `${url}/metrics`);
    // every phase has its own wallets, and the record of the client is the one of all of them
    const record = {
      outcomes: new OutcomeLedger(),
      initialBalances: new Map<string, string>(),
      unsettled: new Map<string, Unsettled>(),
    };
    const contextFor = (index: number) => ({
      ...newContext(apis, SEED + index),
      ...record,
    });
    // L-6 reads the worst lag of the whole run. Every 5 s, not every second as the scraper of each phase: a scrape is two reads of the database
    // for each instance, and a second scraper at the same pace was a load of its own.
    const wholeRun = cfg.infra
      ? new MetricsScraper(metricsUrls, 5_000)
      : undefined;
    wholeRun?.start();

    // one line for each step, with the time: a run is twenty minutes of silence otherwise, and one that stalls says nothing of where
    const progress = (what: string) =>
      console.log(`[${new Date().toISOString().slice(11, 19)}] ${what}`);
    const plan = profilePlan(cfg.profile);
    const phases: PhaseReport[] = [];
    let saturation = Number.NaN;
    const measured: { throughputOk: number; maxOutboxLagS: number }[] = [];
    for (const [index, spec] of plan.entries()) {
      const load = spec.load(saturation);
      progress(`${spec.name} (${paramsOf(load)})`);
      const scraper = new MetricsScraper(metricsUrls, 1_000);
      const before = await scraper.scrapeNow();
      scraper.start();
      const result = await runPhase({
        scenario: spec.scenario(),
        ctx: contextFor(index),
        ...spec.timing,
        load,
      });
      const after = await scraper.stop();
      // The next phase starts with the outbox up to date, so that each phase is of its own load and not of what the one before left behind.
      // How long that takes is a result of the phase that left it: it is printed with it.
      const quiet = await runOutboxLag({
        scraper,
        publishers: apis.length,
        timeoutMs: OUTBOX_QUIET_MS,
      });
      const server = {
        ...serverNumbers(before, after),
        outboxDrainS: quiet.drainMs / 1000,
      };
      phases.push(phaseReport(result, spec.name, load, spec.timing, server));
      if (spec.measuresSaturation) {
        measured.push({
          throughputOk: result.throughputOk,
          maxOutboxLagS: server.maxOutboxLagS,
        });
        saturation = sustainableSaturation(measured);
      }
    }

    // shortcut: the infrastructure scenarios below have never run against an app (there is none yet): the first full run settles the probes and the times.
    const infra: InfraReport = {};
    if (cfg.infra && wholeRun) {
      const i = cfg.infra;
      const pending = async () =>
        (
          await target.sql.query<{ n: number }>(
            "select count(*)::int as n from outbox_messages where published_at is null",
          )
        )[0]!.n;
      const underLoad = (index: number, name: string, steadyMs: number) => {
        const load = shareOfSaturation(0.5)(saturation);
        const timing = { warmupMs: 10_000, steadyMs, cooldownMs: 5_000 };
        return {
          load,
          timing,
          phase: async () =>
            phaseReport(
              await runPhase({
                scenario: manyWallets(),
                ctx: contextFor(index),
                ...timing,
                load,
              }),
              name,
              load,
              timing,
              { lockConflicts: Number.NaN, maxOutboxLagS: Number.NaN },
            ),
        };
      };
      progress("L-5 caminho SQS");
      infra.sqsPath = {
        messages: 3_000,
        ...(await runSqsPath({
          queues: i.queues,
          messages: 3_000,
          sql: target.sql,
        })),
      };
      progress("L-6 outbox");
      infra.outbox = [
        await runOutboxLag({ scraper: wholeRun, publishers: apis.length }),
      ];
      progress("L-7 queda do SQS");
      const cut = underLoad(plan.length, "L-7 queda do SQS", 75_000);
      const outage = await runSqsOutage({
        sqsProxy: i.sqsProxy,
        cutMs: 60_000,
        cutAfterMs: 10_000,
        phase: cut.phase,
        backlog: pending,
        pollMs: 1_000,
      }); // the backlog is counted: once a second is enough
      infra.sqsOutage = {
        cutMs: 60_000,
        backlogPeak: outage.backlogPeak,
        recoveryMs: outage.recoveryMs,
        phase: outage.phase as PhaseReport,
      };
      progress("L-8 PG pausado");
      const pause = underLoad(plan.length + 1, "L-8 PG pausado", 40_000);
      const paused = await runPgPause({
        pgProxy: i.pgProxy,
        pauseMs: 10_000,
        pauseAfterMs: 10_000,
        phase: pause.phase,
        ready: async () => (await apis[0]!.health("ready")).status === 200,
      });
      infra.pgPause = {
        pauseMs: 10_000,
        backpressure: paused.backpressure,
        otherErrors: paused.otherErrors,
        recoveryMs: paused.recoveryMs,
        phase: paused.phase as PhaseReport,
      };
      await wholeRun.stop();
    }

    // what ended as a 503 or with no answer is asked again, with its key, before anything is compared: the record is of what the client was told in the end
    progress(
      `reenvio do que ficou sem desfecho (${record.unsettled.size}) e reconciliação`,
    );
    const settled = await settleUnknown({
      apis,
      outcomes: record.outcomes,
      unsettled: record.unsettled,
    });
    await target.beforeReconcile();
    const reconciliation = await reconcileRun(
      target.sql,
      record.outcomes,
      record.initialBalances,
    );
    // a run inside a container is told the commit and the Docker version by whoever started it, and says which machine the containers are on
    const host: Record<string, string> = process.env.LOAD_HOST
      ? { hospedeiro: process.env.LOAD_HOST }
      : {};
    const env = await captureEnvironment({
      sql: target.sql,
      instances: apis.length,
      extra: { perfil: cfg.profile, alvo: target.kind, ...host },
      known: knownFromEnv(process.env),
    });
    const everyPhase = [
      ...phases,
      ...(infra.sqsOutage ? [infra.sqsOutage.phase] : []),
      ...(infra.pgPause ? [infra.pgPause.phase] : []),
    ];
    const stalledMs = stalls.stop();
    const result: LoadResult = {
      startedAt,
      profile: cfg.profile,
      target: target.kind,
      env,
      method: [
        `Alvo: ${target.kind === "stub" ? "o stub em memória (sem aplicação, Postgres ou SQS reais)" : `a aplicação em ${target.baseUrls.join(", ")}`}.`,
        `Perfil ${cfg.profile}: ${plan.length} fases. Semente do gerador: ${SEED} mais o índice da fase, o que repete a sequência de requisições (não os tempos).`,
        cfg.profile === "smoke"
          ? "A taxa do laço aberto é fixa em 100 req/s: o perfil smoke não procura a saturação."
          : "As taxas do laço aberto são 60% e 80% da saturação: a maior vazão das fases fechadas de L-1 em que a outbox acompanhou (lag de até 5 s), ou a maior de todas se nenhuma acompanhou. Um laço fechado vai além disso por algum tempo, deixando os eventos para depois, e essa taxa o sistema não sustenta.",
        "As carteiras de cada fase são só dela; o registro do cliente é o de todas as fases.",
        `Entre uma fase e a seguinte o gerador espera a outbox ficar em dia (até ${OUTBOX_QUIET_MS / 1000} s): cada fase mede a própria carga, e o tempo que a outbox levou para voltar ao dia aparece na fase que a atrasou.`,
        `O cliente HTTP do gerador mantém até ${Number(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS) || 256} requisições em voo; além disso elas esperam no próprio gerador, e essa espera entra na latência do laço aberto.`,
        ...(cfg.note ? [cfg.note] : []),
      ].join(" "),
      phases,
      infra,
      reconciliation,
      settled,
      stalledMs,
      ok: isValidRun(reconciliation, everyPhase, stalledMs),
    };
    mkdirSync(dirname(cfg.outPath), { recursive: true });
    writeFileSync(cfg.outPath, renderReport(result));
    mkdirSync(cfg.resultsDir, { recursive: true });
    writeFileSync(jsonPathFor(cfg, startedAt), JSON.stringify(result, null, 2));
    return result;
  } finally {
    stalls.stop(); // a run that failed leaves no timer behind
    await target.close();
  }
}

async function main(argv: string[]): Promise<number> {
  let cfg: LoadConfig;
  try {
    cfg = parseArgs(argv);
  } catch (error) {
    console.error(`run-load: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  keepAwake(); // a laptop that sleeps in the middle of a run is a run of nothing
  let suite: Suite | undefined;
  try {
    if (!cfg.stub && !cfg.baseUrls) {
      // on its own system: the processes, the database and the queues of the test infrastructure, with the proxies L-7 and L-8 need
      // the proxies in processes of their own: inside this one, which makes the load, they would be a queue in front of the system's database
      suite = await bootSuite({
        instances: 3,
        proxies: "process",
        entry: cfg.entry,
        env: SHIPPED_TIMINGS,
      });
      cfg = {
        ...cfg,
        baseUrls: suite.cluster.instances.map((instance) => instance.baseUrl),
        databaseUrl: suite.db.url,
        infra: {
          queues: suite.queues,
          sqsProxy: suite.proxies!.sqs,
          pgProxy: suite.proxies!.pg,
        },
        note: "A aplicação são três processos com todos os papéis e a configuração padrão do serviço: os tempos reduzidos que a suíte de testes usa não se aplicam aqui. O Postgres e o LocalStack são os da infraestrutura de teste, atrás de proxies TCP que as fases L-7 e L-8 cortam; cada proxy roda num processo próprio, fora do gerador.",
      };
    }
    if (cfg.baseUrls && cfg.queues && cfg.dockerFaults && !cfg.infra) {
      // a system that runs in containers: its faults are Docker's to make (the queue taken off the network, Postgres paused)
      const docker = dockerApi();
      const { postgres, queue, network } = cfg.dockerFaults;
      cfg = {
        ...cfg,
        infra: {
          queues: cfg.queues,
          sqsProxy: networkSwitch(docker, {
            container: queue,
            network,
            aliases: [new URL(cfg.queues.events).hostname],
          }),
          pgProxy: pauseSwitch(docker, postgres),
        },
        note: `A aplicação são ${cfg.baseUrls.length} contêineres da imagem do serviço, com todos os papéis e a configuração padrão, na mesma rede do Docker que o Postgres, o LocalStack e este gerador: nenhuma requisição, instrução SQL ou chamada à fila sai dessa rede, e não há proxy no caminho. As falhas de L-7 e L-8 são feitas pelo Docker: o contêiner da fila é tirado da rede e o do Postgres é pausado.`,
      };
    }
    const result = await runLoad(cfg);
    console.log(
      `report: ${cfg.outPath}\nresults: ${jsonPathFor(cfg, result.startedAt)}\n${result.ok ? "valid run" : "INVALID run: see the report"}`,
    );
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`run-load: ${(error as Error).message}`);
    return 2;
  } finally {
    await suite?.stop();
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
