// The report of a load run, in Markdown: the environment, how it was measured, one table per phase, what the reconciliation found, the
// infrastructure scenarios, and what the numbers cannot be used to conclude. Whatever the system did not say is "n/a": a report never invents a
// number, and a run that failed its reconciliation or had errors says it is invalid before anything else.
import { readFileSync } from "node:fs";
import type { EnvironmentInfo } from "./env-capture";
import type { PhaseResult } from "./phases";
import type { reconcileRun } from "./reconcile";
import type { runOutboxLag } from "./scenarios/outbox-lag";
import type { runSqsPath } from "./scenarios/sqs-path";
import type { Settled } from "./settle";
import { STALL_LIMIT_MS } from "./stall-watch";

export interface PhaseReport extends PhaseResult {
  params: string; // the load in words: "8 usuários", "300 req/s"
  warmupMs: number;
  cooldownMs: number;
  // what /metrics said during the phase (NaN when it did not), and how long the outbox took to be up to date after it (NaN: it was not, in the
  // time the generator waits; absent: not measured)
  server: {
    lockConflicts: number;
    maxOutboxLagS: number;
    outboxDrainS?: number;
  };
}
export interface InfraReport {
  sqsPath?: { messages: number } & Awaited<ReturnType<typeof runSqsPath>>;
  outbox?: Awaited<ReturnType<typeof runOutboxLag>>[]; // one run per number of publishers
  sqsOutage?: {
    cutMs: number;
    backlogPeak: number;
    recoveryMs: number;
    phase: PhaseReport;
  };
  pgPause?: {
    pauseMs: number;
    backpressure: number;
    otherErrors: number;
    recoveryMs: number;
    phase: PhaseReport;
  };
}
export interface LoadResult {
  startedAt: string;
  profile: "smoke" | "full";
  target: "app" | "stub";
  env: EnvironmentInfo;
  method: string;
  phases: PhaseReport[];
  infra: InfraReport;
  reconciliation: Awaited<ReturnType<typeof reconcileRun>>;
  settled: Settled; // the requests with no definitive answer, and what asking again found
  stalledMs: number; // the longest time the run itself was stopped (stall-watch.ts)
  ok: boolean;
}

const TEMPLATE = new URL(
  "../../../docs/LOAD-TEST.template.md",
  import.meta.url,
);

const num = (x: number, digits = 1) =>
  Number.isFinite(x) ? x.toFixed(digits) : "n/a";
const withUnit = (x: number, unit: string, digits = 1) =>
  Number.isFinite(x) ? `${x.toFixed(digits)} ${unit}` : "n/a";
const seconds = (ms: number) => withUnit(ms / 1000, "s");
const count = (x: number) =>
  Number.isFinite(x) ? String(Math.round(x)) : "n/a";
const percent = (x: number) =>
  Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : "n/a";
// a cell is one line, and a | in it is escaped: a detail that came from an error message (several lines, any characters) must not break the table
const cell = (x: string | number) =>
  String(x)
    .replace(/\s*\n\s*/g, " ")
    .replace(/\|/g, "\\|");
const table = (rows: (string | number)[][], header: string[]) =>
  [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ].join("\n");
const divergences = (n: number) =>
  `${n} ${n === 1 ? "divergência" : "divergências"}`;
const pairs = (rows: [string, string | number][], header = "Item") =>
  table(rows, [header, "Valor"]);

function environment(env: EnvironmentInfo): string {
  const rows: [string, string][] = [
    ["CPU", `${env.cpu.model}, ${env.cpu.cores} núcleos`],
    ["Memória", `${env.memoryGb} GB`],
    ["Sistema operacional", env.os],
    ["Bun", env.bun],
    ["Docker", env.docker],
    ["PostgreSQL", env.postgres.version],
    ["fsync", env.postgres.fsync],
    ["synchronous_commit", env.postgres.synchronousCommit],
    ["shared_buffers", env.postgres.sharedBuffers],
    ["max_connections", env.postgres.maxConnections],
    ["Instâncias do app", String(env.instances)],
    [
      "Commit",
      env.git.dirty
        ? `${env.git.sha} (árvore modificada: o commit sozinho não reproduz a execução)`
        : env.git.sha,
    ],
    ...Object.entries(env.extra).map(([k, v]): [string, string] => [k, v]),
  ];
  return pairs(rows);
}

// what the errors of a phase were, the most frequent first
const causes = (errors: Record<string, number>) =>
  Object.entries(errors)
    .sort((a, b) => b[1] - a[1])
    .map(([cause, n]) => `${n} × ${cause}`)
    .join(", ");

function phaseTable(
  p: PhaseReport,
  o: { heading: boolean } = { heading: true },
): string {
  const loop = `${p.mode === "open" ? "aberto" : "fechado"}, ${p.params}`;
  return [
    ...(o.heading ? [`### ${p.name}`, ""] : []),
    pairs(
      [
        ["Laço", loop],
        [
          "Duração",
          `aquecimento ${p.warmupMs / 1000} s, regime ${p.durationMs / 1000} s, esfriamento ${p.cooldownMs / 1000} s`,
        ],
        ["Requisições no regime", count(p.requests)],
        ["Vazão (ok)", withUnit(p.throughputOk, "req/s")],
        ["p50", withUnit(p.p50, "ms")],
        ["p95", withUnit(p.p95, "ms")],
        ["p99", withUnit(p.p99, "ms")],
        ["p99.9", withUnit(p.p999, "ms")],
        ["máximo", withUnit(p.max, "ms")],
        ...(p.scheduleLagMs === undefined
          ? []
          : [
              ["Atraso máximo do gerador", withUnit(p.scheduleLagMs, "ms")] as [
                string,
                string,
              ],
            ]),
        ["Taxa de erro", percent(p.errorRate)],
        ...(p.byKind.error === 0
          ? []
          : [["Erros, por causa", causes(p.errors)] as [string, string]]),
        ["503 (contrapressão)", count(p.byKind.backpressure)],
        ["422 (negócio)", count(p.byKind.business)],
        ["409 (conflito esperado)", count(p.byKind.conflict)],
        ["Conflitos de lock", count(p.server.lockConflicts)],
        ["Lag máximo da outbox", withUnit(p.server.maxOutboxLagS, "s")],
        ...(p.server.outboxDrainS === undefined
          ? []
          : [
              [
                "Outbox em dia depois da fase",
                Number.isNaN(p.server.outboxDrainS)
                  ? "não ficou em dia no tempo de espera"
                  : withUnit(p.server.outboxDrainS, "s"),
              ] as [string, string],
            ]),
      ],
      "Métrica",
    ),
    // counted from the planned instant, a request that left late carries the generator's delay: said in so many words when it is large
    ...(p.scheduleLagMs !== undefined && p.scheduleLagMs >= LATE_GENERATOR_MS
      ? [
          "",
          `**O gerador atrasou até ${(p.scheduleLagMs / 1000).toFixed(1)} s em relação ao plano nesta fase: os percentis incluem esse atraso, que é do gerador e não do serviço.**`,
        ]
      : []),
  ].join("\n");
}

const LATE_GENERATOR_MS = 1_000;
const one = (n: number, singular: string, plural: string) =>
  `${n} ${n === 1 ? singular : plural}`;
function unknownOutcomes(s: Settled): string {
  if (s.asked === 0) return "Nenhuma requisição ficou sem desfecho definitivo.";
  return [
    `${one(s.asked, "requisição terminou", "requisições terminaram")} em 503 ou sem resposta, o que não diz se a transação foi gravada.`,
    "Reenviadas com a mesma chave antes da conferência:",
    `${one(s.alreadyApplied, "já estava aplicada", "já estavam aplicadas")} (o commit tinha acontecido e a resposta se perdeu),`,
    `${one(s.appliedNow, "foi aplicada", "foram aplicadas")} no reenvio,`,
    `${one(s.rejected, "foi rejeitada", "foram rejeitadas")} e`,
    `${one(s.unresolved, "continuou", "continuaram")} sem resposta definitiva.`,
  ].join(" ");
}

function reconciliation(
  r: LoadResult["reconciliation"],
  settled: Settled,
): string {
  if (r.ok)
    return `Resultado: **ok**. ${r.wallets} carteiras conferidas contra o registro do cliente, sem divergência.\n\n${unknownOutcomes(settled)}`;
  const shown = r.divergences.slice(0, 30);
  return [
    unknownOutcomes(settled),
    "",
    `Resultado: **divergente**. ${r.wallets} carteiras conferidas, ${divergences(r.divergences.length)}.`,
    "",
    table(
      shown.map((d) => [d.rule, d.walletId ?? "", d.detail]),
      ["Regra", "Carteira", "Detalhe"],
    ),
    ...(r.divergences.length > shown.length
      ? ["", `(mais ${r.divergences.length - shown.length} não listadas)`]
      : []),
  ].join("\n");
}

const recovery = (ms: number) =>
  Number.isFinite(ms) ? seconds(ms) : "não se recuperou no tempo limite";

function infra(i: InfraReport): string {
  const ran: string[] = [];
  const notRun: string[] = [];
  if (i.sqsPath) {
    const drained = Number.isFinite(i.sqsPath.drainMs)
      ? `drenadas em ${seconds(i.sqsPath.drainMs)}`
      : "não drenaram no tempo limite";
    ran.push(
      `### L-5 caminho SQS\n\n${i.sqsPath.messages} mensagens na fila de comandos: ${drained}, ${withUnit(i.sqsPath.msgPerSec, "mensagens por segundo")}. DLQ: ${i.sqsPath.dlq}. O tempo vai do primeiro envio até cada mensagem ter efeito ou estar na DLQ.`,
    );
  } else notRun.push("- L-5: não executado neste perfil.");
  if (i.outbox?.length) {
    // nothing published while it was watched: the outbox had nothing pending when the load ended, and that is neither a time nor a rate
    const rows = i.outbox.map((o) =>
      o.eventsPerSec === 0
        ? [o.publishers, withUnit(o.maxLagS, "s"), "já estava vazia", "n/a"]
        : [
            o.publishers,
            withUnit(o.maxLagS, "s"),
            Number.isFinite(o.drainMs) ? seconds(o.drainMs) : "não drenou",
            num(o.eventsPerSec),
          ],
    );
    ran.push(
      `### L-6 outbox\n\n${table(rows, ["Publishers", "Lag máximo", "Tempo para drenar", "Eventos por segundo"])}`,
    );
  } else notRun.push("- L-6: não executado neste perfil.");
  if (i.sqsOutage) {
    const o = i.sqsOutage;
    ran.push(
      `### L-7 queda do SQS\n\nCorte de ${o.cutMs / 1000} s com HTTP aberto sob carga. Backlog máximo da outbox: ${count(o.backlogPeak)}. Recuperação, contada da volta do SQS até o backlog voltar ao nível de antes do corte: ${recovery(o.recoveryMs)}.\n\n${phaseTable(o.phase, { heading: false })}`,
    );
  } else notRun.push("- L-7: não executado neste perfil.");
  if (i.pgPause) {
    const o = i.pgPause;
    ran.push(
      `### L-8 PG pausado\n\nPausa de ${o.pauseMs / 1000} s do Postgres com HTTP sob carga. 503 (contrapressão): ${count(o.backpressure)}. Outros erros: ${count(o.otherErrors)}. Recuperação, contada da volta do Postgres até /health/ready responder 200: ${recovery(o.recoveryMs)}.\n\n${phaseTable(o.phase, { heading: false })}`,
    );
  } else notRun.push("- L-8: não executado neste perfil.");
  return [...ran, notRun.join("\n")].filter(Boolean).join("\n\n");
}

function verdict(r: LoadResult): string {
  const reasons: string[] = [];
  if (r.stalledMs >= STALL_LIMIT_MS)
    reasons.push(
      `a execução ficou parada por ${Math.round(r.stalledMs / 1000)} s (a máquina dormiu, ou o processo foi suspenso)`,
    );
  if (!r.reconciliation.ok)
    reasons.push(
      `a reconciliação encontrou ${divergences(r.reconciliation.divergences.length)}`,
    );
  for (const p of [
    ...r.phases,
    ...[r.infra.sqsOutage?.phase, r.infra.pgPause?.phase].filter(
      (x) => x !== undefined,
    ),
  ])
    if (p.errorRate > 0)
      reasons.push(
        `a fase "${p.name}" teve ${p.byKind.error} ${p.byKind.error === 1 ? "erro" : "erros"} em ${p.requests} requisições (${causes(p.errors)})`,
      );
  return r.ok && reasons.length === 0
    ? "execução **VÁLIDA**."
    : `execução **INVÁLIDA**: ${reasons.join("; ") || "o resultado foi marcado como inválido"}. Não use os números.`;
}

export function renderReport(r: LoadResult): string {
  const banner =
    r.target === "stub"
      ? "> **Esta execução foi contra o stub, não contra o sistema.** Os números medem o gerador e uma latência conhecida do stub, não a aplicação: não os cite como resultado dela.\n\n"
      : "";
  const fill: Record<string, string> = {
    BANNER: banner,
    PROFILE: r.profile,
    STARTED_AT: r.startedAt,
    VERDICT: verdict(r),
    ENVIRONMENT: environment(r.env),
    METHOD: r.method,
    PHASES: r.phases.map((p) => phaseTable(p)).join("\n\n"),
    RECONCILIATION: reconciliation(r.reconciliation, r.settled),
    INFRA: infra(r.infra),
  };
  return readFileSync(TEMPLATE, "utf8").replace(
    /\{\{([A-Z_]+)\}\}/g,
    (_m, name: string) => fill[name] ?? "",
  );
}
