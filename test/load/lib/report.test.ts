import { expect, test } from "bun:test";
import type { EnvironmentInfo } from "./env-capture";
import { type LoadResult, type PhaseReport, renderReport } from "./report";

const env: EnvironmentInfo = {
  cpu: { model: "Apple M2 Pro", cores: 10 },
  memoryGb: 16,
  os: "Darwin 25.1.0 arm64",
  bun: "1.3.5",
  docker: "Docker version 27.1.1, build 6312585",
  postgres: {
    version: "PostgreSQL 16.4 on aarch64",
    fsync: "off",
    synchronousCommit: "on",
    sharedBuffers: "128MB",
    maxConnections: "100",
  },
  instances: 3,
  git: { sha: "a".repeat(40), dirty: true },
  extra: { pool: "10" },
};
const phase = (name: string, over: Partial<PhaseReport> = {}): PhaseReport => ({
  name,
  mode: "closed",
  durationMs: 60_000,
  params: "8 usuários",
  warmupMs: 10_000,
  cooldownMs: 5_000,
  requests: 24_680,
  byKind: {
    ok: 24_010,
    business: 600,
    conflict: 30,
    backpressure: 40,
    error: 0,
  },
  throughputOk: 400,
  p50: 12.34,
  p95: 45.67,
  p99: 89.01,
  p999: 123.45,
  max: 234.56,
  errorRate: 0,
  errors: {},
  server: { lockConflicts: 7, maxOutboxLagS: 2.5 },
  ...over,
});
const result = (over: Partial<LoadResult> = {}): LoadResult => ({
  startedAt: "2026-11-29T10:00:00.000Z",
  profile: "full",
  target: "app",
  env,
  method: "Fases: L-1 muitas wallets, fechado com 8 usuários; semente 42.",
  phases: [
    phase("L-1 muitas wallets"),
    phase("L-2 wallet quente", { mode: "open", params: "300 req/s" }),
  ],
  infra: {},
  reconciliation: { ok: true, wallets: 200, divergences: [] },
  settled: {
    asked: 0,
    alreadyApplied: 0,
    appliedNow: 0,
    rejected: 0,
    unresolved: 0,
  },
  stalledMs: 12,
  ok: true,
  ...over,
});

test("report contains every required section and the fixed limitations section", () => {
  const md = renderReport(result());
  for (const heading of [
    "# Teste de carga",
    "## Ambiente",
    "## Metodologia",
    "## Fases",
    "## Reconciliação",
    "## Infraestrutura (L-5 a L-8)",
    "## O que não se pode concluir",
  ])
    expect(md.split("\n")).toContain(heading);
  // the environment, row by row
  for (const row of [
    "| CPU | Apple M2 Pro, 10 núcleos |",
    "| Memória | 16 GB |",
    "| Sistema operacional | Darwin 25.1.0 arm64 |",
    "| Bun | 1.3.5 |",
    "| Docker | Docker version 27.1.1, build 6312585 |",
    "| PostgreSQL | PostgreSQL 16.4 on aarch64 |",
    "| fsync | off |",
    "| synchronous_commit | on |",
    "| shared_buffers | 128MB |",
    "| max_connections | 100 |",
    "| Instâncias do app | 3 |",
    "| pool | 10 |",
  ])
    expect(md.split("\n")).toContain(row);
  expect(md).toContain("- **Perfil:** full");
  expect(md).toContain("- **Início:** 2026-11-29T10:00:00.000Z");
  expect(md).not.toMatch(/\{\{/); // every marker of the template was filled
  expect(md).toContain(
    "| Lag máximo da outbox | 2.5 s |\n\n### L-2 wallet quente",
  ); // a blank line between the tables of two phases
  for (const text of [
    "Apple M2 Pro",
    "10 núcleos",
    "16 GB",
    "Darwin 25.1.0 arm64",
    "1.3.5",
    "Docker version 27.1.1",
    "PostgreSQL 16.4",
    "fsync",
    "off",
    "synchronous_commit",
    "shared_buffers",
    "128MB",
    "max_connections",
    "100",
    "a".repeat(40),
    "pool",
    "10",
  ])
    expect(md).toContain(text);
  expect(md).toContain("árvore modificada"); // the tree had changes: the sha alone would not reproduce the run
  expect(md).toContain(
    "Fases: L-1 muitas wallets, fechado com 8 usuários; semente 42.",
  );
  // a table per phase, row by row, with the numbers as the recorder gave them
  for (const row of [
    "| Laço | fechado, 8 usuários |",
    "| Laço | aberto, 300 req/s |",
    "| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |",
    "| Requisições no regime | 24680 |",
    "| Vazão (ok) | 400.0 req/s |",
    "| p50 | 12.3 ms |",
    "| p95 | 45.7 ms |",
    "| p99 | 89.0 ms |",
    "| p99.9 | 123.5 ms |",
    "| máximo | 234.6 ms |",
    "| Taxa de erro | 0.00% |",
  ])
    expect(md.split("\n")).toContain(row);
  for (const text of [
    "### L-1 muitas wallets",
    "### L-2 wallet quente",
    "fechado, 8 usuários",
    "aberto, 300 req/s",
    "aquecimento 10 s, regime 60 s, esfriamento 5 s",
    "24680",
    "400.0 req/s",
    "12.3 ms",
    "45.7 ms",
    "89.0 ms",
    "123.5 ms",
    "234.6 ms",
    "0.00%",
    "| 503 (contrapressão) | 40 |",
    "| 422 (negócio) | 600 |",
    "| 409 (conflito esperado) | 30 |",
    "| Conflitos de lock | 7 |",
    "| Lag máximo da outbox | 2.5 s |",
  ])
    expect(md).toContain(text);
  // the fixed section: each limit that the run cannot get rid of
  const limits = md.slice(md.indexOf("## O que não se pode concluir"));
  for (const text of [
    "mesma máquina",
    "loopback",
    "máquina virtual",
    "LocalStack não é o SQS real",
    "duração curta",
    "laço fechado",
    "picos são amostras",
    "ack HTTP não mede o consumidor",
    "outro hardware",
    "fsync",
  ])
    expect(limits).toContain(text);
  expect(md).toContain("**VÁLIDA**");
});

test("what the system did not say is n/a, and nothing in the report is NaN, undefined or an object", () => {
  const silent = phase("L-3 sem resposta", {
    byKind: { ok: 0, business: 0, conflict: 0, backpressure: 12, error: 0 },
    requests: 12,
    throughputOk: 0,
    p50: Number.NaN,
    p95: Number.NaN,
    p99: Number.NaN,
    p999: Number.NaN,
    max: Number.NaN,
    errorRate: 0,
    server: { lockConflicts: Number.NaN, maxOutboxLagS: Number.NaN },
  });
  const md = renderReport(result({ phases: [silent] }));
  expect(md).toContain("| p99 | n/a |");
  expect(md).toContain("| Conflitos de lock | n/a |");
  expect(md).toContain("| Lag máximo da outbox | n/a |");
  expect(md).not.toMatch(/NaN|undefined|\[object|Infinity/);
});

test("an error rate that is not a number is n/a, and does not make the run invalid by itself", () => {
  const md = renderReport(
    result({
      phases: [phase("L-1 muitas wallets", { errorRate: Number.NaN })],
    }),
  );
  expect(md.split("\n")).toContain("| Taxa de erro | n/a |");
  expect(md).toContain("execução **VÁLIDA**");
});

test("report marks the run invalid when reconciliation fails, with the rule, the wallet and the numbers", () => {
  const md = renderReport(
    result({
      ok: false,
      reconciliation: {
        ok: false,
        wallets: 200,
        divergences: [
          {
            rule: "balance-matches-record",
            walletId: "w-1",
            detail:
              "balance 986.00 in the system, 985.00 from what the client was promised",
          },
          {
            rule: "one-transaction-per-key",
            detail: "key provider-a:tx-1 of provider-a has 2 transactions",
          },
        ],
      },
    }),
  );
  expect(md).toContain("**INVÁLIDA**");
  expect(md).not.toContain("**VÁLIDA**");
  expect(md).toContain("2 divergências");
  for (const text of [
    "balance-matches-record",
    "w-1",
    "balance 986.00 in the system, 985.00 from what the client was promised",
    "one-transaction-per-key",
    "provider-a:tx-1",
  ])
    expect(md).toContain(text);
});

test("report marks the run invalid when a phase had errors, and says which", () => {
  const md = renderReport(
    result({
      ok: false,
      phases: [
        phase("L-1 muitas wallets"),
        phase("L-2 wallet quente", {
          errorRate: 0.5,
          byKind: {
            ok: 5,
            business: 0,
            conflict: 0,
            backpressure: 0,
            error: 5,
          },
          requests: 10,
        }),
      ],
    }),
  );
  expect(md).toContain("**INVÁLIDA**");
  expect(md).toContain("L-2 wallet quente");
  expect(md).toContain("50.00%");
  expect(md.slice(0, md.indexOf("## Ambiente"))).toContain("L-2 wallet quente"); // in the verdict at the top, not only in the table
  expect(md.split("\n")).toContain("| Taxa de erro | 50.00% |"); // and in the table of its phase
});

test("a run against the stub says so at the top, and a run against the app does not", () => {
  expect(renderReport(result({ target: "stub" })).slice(0, 600)).toContain(
    "contra o stub, não contra o sistema",
  );
  expect(renderReport(result())).not.toContain("contra o stub");
});

test("the infrastructure scenarios are listed with their numbers, and a recovery that did not happen says so", () => {
  const md = renderReport(
    result({
      infra: {
        sqsPath: {
          messages: 3_000,
          drainMs: 18_400,
          msgPerSec: 163.04,
          dlq: 0,
        },
        outbox: [
          { publishers: 1, maxLagS: 9.5, drainMs: 12_000, eventsPerSec: 250 },
          {
            publishers: 3,
            maxLagS: 4.5,
            drainMs: Number.NaN,
            eventsPerSec: Number.NaN,
          },
        ],
        sqsOutage: {
          cutMs: 60_000,
          backlogPeak: 5_400,
          recoveryMs: 22_500,
          phase: phase("L-7 queda do SQS"),
        },
        pgPause: {
          pauseMs: 10_000,
          backpressure: 321,
          otherErrors: 0,
          recoveryMs: Number.NaN,
          phase: phase("L-8 PG pausado"),
        },
      },
    }),
  );
  const infra = md.slice(
    md.indexOf("## Infraestrutura"),
    md.indexOf("## O que não se pode concluir"),
  );
  for (const text of [
    "L-5",
    "3000 mensagens",
    "18.4 s",
    "163.0 mensagens por segundo",
    "DLQ: 0",
    "L-6",
    "| 1 | 9.5 s | 12.0 s | 250.0 |",
    "| 3 | 4.5 s | não drenou | n/a |",
    "L-7",
    "Corte de 60 s",
    "5400",
    "22.5 s",
    "L-8",
    "Pausa de 10 s",
    "321",
    "não se recuperou",
  ])
    expect(infra).toContain(text);
  expect(infra.split("### L-7 queda do SQS")).toHaveLength(2); // the HTTP phase under the cut has its table, under the heading of the scenario and not under one of its own
  expect(infra.split("### L-8 PG pausado")).toHaveLength(2);
});

test("an outbox that had nothing pending when the load ended says so: a drain of nothing is not a time, and no rate comes of it", () => {
  const md = renderReport(
    result({
      infra: {
        outbox: [{ publishers: 3, maxLagS: 1.1, drainMs: 4, eventsPerSec: 0 }],
      },
    }),
  );
  expect(md).toContain("| 3 | 1.1 s | já estava vazia | n/a |");
  expect(md).not.toContain("| 0.0 |");
});

test("the reconciliation says how many requests ended with no definitive answer and what asking again found", () => {
  const none = renderReport(
    result({
      settled: {
        asked: 0,
        alreadyApplied: 0,
        appliedNow: 0,
        rejected: 0,
        unresolved: 0,
      },
    }),
  );
  expect(none).toContain("Nenhuma requisição ficou sem desfecho definitivo.");
  const some = renderReport(
    result({
      settled: {
        asked: 523,
        alreadyApplied: 2,
        appliedNow: 519,
        rejected: 1,
        unresolved: 1,
      },
    }),
  );
  expect(some).toContain("523 requisições terminaram em 503 ou sem resposta");
  expect(some).toContain("2 já estavam aplicadas");
  expect(some).toContain("519 foram aplicadas no reenvio");
  expect(some).toContain("1 foi rejeitada");
  expect(some).toContain("1 continuou sem resposta definitiva");
});

test("with no infrastructure scenarios the section says they were not run", () => {
  const md = renderReport(result());
  const infra = md.slice(
    md.indexOf("## Infraestrutura"),
    md.indexOf("## O que não se pode concluir"),
  );
  for (const id of ["L-5", "L-6", "L-7", "L-8"])
    expect(infra).toContain(`${id}: não executado`);
});

test("an environment that could not be read is said, not left blank", () => {
  const md = renderReport(
    result({
      env: {
        ...env,
        docker: "unavailable",
        git: { sha: "unknown", dirty: false },
      },
    }),
  );
  expect(md).toContain("unavailable");
  expect(md).toContain("unknown");
  expect(md).not.toContain("árvore modificada");
});

test("every table of the report has a header, a separator and rows of the same width", () => {
  const md = renderReport(
    result({
      infra: {
        sqsPath: { messages: 10, drainMs: 1_000, msgPerSec: 10, dlq: 0 },
        outbox: [
          { publishers: 1, maxLagS: 1, drainMs: 1_000, eventsPerSec: 10 },
        ],
        sqsOutage: {
          cutMs: 1_000,
          backlogPeak: 1,
          recoveryMs: 1_000,
          phase: phase("L-7"),
        },
        pgPause: {
          pauseMs: 1_000,
          backpressure: 1,
          otherErrors: 0,
          recoveryMs: 1_000,
          phase: phase("L-8"),
        },
      },
      ok: false,
      reconciliation: {
        ok: false,
        wallets: 1,
        divergences: [
          {
            rule: "invariants",
            walletId: "w-1",
            detail:
              "invariant violated:\n  - balance-equals-ledger-sum: wallet w-1: balance 1 | ledger 2",
          },
        ],
      },
    }),
  );
  const lines = md.split("\n");
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith("|") || lines[i - 1]?.startsWith("|")) continue;
    const block: string[] = [];
    for (let j = i; lines[j]?.startsWith("|"); j++) block.push(lines[j]!);
    const width = (line: string) =>
      line.replace(/\\\|/g, "").split("|").length - 2; // the cells, not counting a \| written inside one
    expect(block[1]).toMatch(/^\|(---\|)+$/);
    for (const line of block) expect(width(line)).toBe(width(block[0]!));
    tables++;
  }
  expect(tables).toBe(7); // the environment, two phases, the divergences, the outbox runs and the two phases under an outage: all of them were looked at
});

test("a divergence with a text of several lines, as the invariants give, stays in its cell", () => {
  const md = renderReport(
    result({
      ok: false,
      reconciliation: {
        ok: false,
        wallets: 1,
        divergences: [
          {
            rule: "invariants",
            detail:
              "invariant violated:\n  - entry-arithmetic: wallet w-1: a | b",
          },
        ],
      },
    }),
  );
  expect(md).toContain(
    "| invariants |  | invariant violated: - entry-arithmetic: wallet w-1: a \\| b |",
  );
});

test("the reconciliation says how many wallets it checked, and lists a divergence per row", () => {
  expect(renderReport(result())).toContain(
    "Resultado: **ok**. 200 carteiras conferidas contra o registro do cliente, sem divergência.",
  );
  const md = renderReport(
    result({
      ok: false,
      reconciliation: {
        ok: false,
        wallets: 3,
        divergences: [
          { rule: "balance-matches-record", walletId: "w-1", detail: "d1" },
          { rule: "one-transaction-per-key", detail: "d2" },
        ],
      },
    }),
  );
  expect(md).toContain(
    "Resultado: **divergente**. 3 carteiras conferidas, 2 divergências.",
  );
  expect(md).toContain("| Regra | Carteira | Detalhe |");
  expect(md).toContain("| balance-matches-record | w-1 | d1 |");
  expect(md).toContain("| one-transaction-per-key |  | d2 |");
  const one = renderReport(
    result({
      ok: false,
      reconciliation: {
        ok: false,
        wallets: 3,
        divergences: [
          { rule: "balance-matches-record", walletId: "w-1", detail: "d1" },
        ],
      },
    }),
  );
  expect(one).toContain(
    "Resultado: **divergente**. 3 carteiras conferidas, 1 divergência.",
  );
  expect(one).toContain(
    "a reconciliação encontrou 1 divergência.".slice(0, -1),
  ); // singular, in the verdict as well
});

test("a long list of divergences shows the first 30 and says how many were left out", () => {
  const divergences = Array.from({ length: 35 }, (_, i) => ({
    rule: "balance-matches-record",
    walletId: `w-${i}`,
    detail: `d${i}`,
  }));
  const md = renderReport(
    result({
      ok: false,
      reconciliation: { ok: false, wallets: 35, divergences },
    }),
  );
  expect(md).toContain("| balance-matches-record | w-29 | d29 |");
  expect(md).not.toContain("| balance-matches-record | w-30 | d30 |");
  expect(md).toContain("(mais 5 não listadas)");
  expect(
    renderReport(
      result({
        ok: false,
        reconciliation: {
          ok: false,
          wallets: 3,
          divergences: divergences.slice(0, 3),
        },
      }),
    ),
  ).not.toContain("não listadas");
});

test("the verdict follows the data and the flag: either one saying invalid makes it invalid, and the reason is given", () => {
  const flagOnly = renderReport(result({ ok: false }));
  expect(flagOnly).toContain("**INVÁLIDA**");
  expect(flagOnly).toContain("o resultado foi marcado como inválido");
  // the reason is how many errors, of how many requests, and what they were: "taxa de erro de 0.00%" said nothing of two requests in 67 580
  const failed = {
    ok: 67_578,
    business: 0,
    conflict: 0,
    backpressure: 0,
    error: 2,
  };
  const dataOnly = renderReport(
    result({
      ok: true,
      phases: [
        phase("L-1 muitas wallets", {
          requests: 67_580,
          byKind: failed,
          errorRate: 2 / 67_580,
          errors: { "sem resposta: ECONNRESET": 2 },
        }),
      ],
    }),
  );
  expect(dataOnly).toContain("**INVÁLIDA**");
  expect(dataOnly).toContain(
    'a fase "L-1 muitas wallets" teve 2 erros em 67580 requisições (2 × sem resposta: ECONNRESET)',
  );
  expect(dataOnly).toContain(
    "| Erros, por causa | 2 × sem resposta: ECONNRESET |",
  );
  expect(renderReport(result())).not.toContain("Erros, por causa"); // a phase with no error has no such row
  const errorsOf = (error: number) => ({
    ok: 24_680 - error,
    business: 0,
    conflict: 0,
    backpressure: 0,
    error,
  });
  const outage = phase("L-7 queda do SQS", {
    byKind: errorsOf(1),
    errorRate: 1 / 24_680,
    errors: { "HTTP 500": 1 },
  });
  const pause = phase("L-8 PG pausado", {
    byKind: errorsOf(4_936),
    errorRate: 0.2,
    errors: {
      "HTTP 500 INTERNAL_ERROR": 936,
      "sem resposta: TimeoutError": 4_000,
    },
  });
  const infraErrors = renderReport(
    result({
      ok: true,
      infra: {
        sqsOutage: {
          cutMs: 1_000,
          backlogPeak: 1,
          recoveryMs: 1_000,
          phase: outage,
        },
        pgPause: {
          pauseMs: 1_000,
          backpressure: 1,
          otherErrors: 1,
          recoveryMs: 1_000,
          phase: pause,
        },
      },
    }),
  );
  // one error is "1 erro"; the causes come with the most frequent first
  expect(infraErrors).toContain(
    'a fase "L-7 queda do SQS" teve 1 erro em 24680 requisições (1 × HTTP 500); a fase "L-8 PG pausado" teve 4936 erros em 24680 requisições (4000 × sem resposta: TimeoutError, 936 × HTTP 500 INTERNAL_ERROR)',
  );
  expect(renderReport(result())).toContain("execução **VÁLIDA**.");
  // a run that was stopped in the middle says so, with for how long; the few milliseconds a timer is late are not a reason
  const slept = renderReport(result({ ok: false, stalledMs: 945_300 }));
  expect(slept).toContain(
    "execução **INVÁLIDA**: a execução ficou parada por 945 s (a máquina dormiu, ou o processo foi suspenso)",
  );
  expect(renderReport(result({ ok: false, stalledMs: 9_000 }))).toContain(
    "o resultado foi marcado como inválido",
  );
});

test("the infrastructure numbers are in the sentence that names them, and a drain that did not happen says so", () => {
  const md = renderReport(
    result({
      infra: {
        sqsPath: {
          messages: 3_000,
          drainMs: Number.NaN,
          msgPerSec: Number.NaN,
          dlq: 7,
        },
        sqsOutage: {
          cutMs: 60_000,
          backlogPeak: 5_400,
          recoveryMs: 22_500,
          phase: phase("x"),
        },
        pgPause: {
          pauseMs: 10_000,
          backpressure: 321,
          otherErrors: 4,
          recoveryMs: 1_500,
          phase: phase("y"),
        },
      },
    }),
  );
  expect(md).toContain(
    "3000 mensagens na fila de comandos: não drenaram no tempo limite, n/a. DLQ: 7.",
  );
  expect(md).toContain("Backlog máximo da outbox: 5400.");
  expect(md).toContain("503 (contrapressão): 321. Outros erros: 4.");
  expect(md).toContain("até /health/ready responder 200: 1.5 s.");
  expect(md).toContain(
    "até o backlog voltar ao nível de antes do corte: 22.5 s.",
  );
});

// In an open loop the latency of a request is counted from the instant it was meant to leave. When the generator itself cannot keep its plan
// (its one thread is busy), that delay is in every percentile, and it is the generator's, not the service's: the report has to say so.
test("an open phase says how late the generator was, a closed one does not, and a late generator is flagged", () => {
  const onTime = renderReport(
    result({
      phases: [
        phase("L-1 muitas wallets"),
        phase("L-1 aberto", {
          mode: "open",
          params: "300 req/s",
          scheduleLagMs: 3.2,
        }),
      ],
    }),
  );
  expect(onTime).toContain("| Atraso máximo do gerador | 3.2 ms |");
  expect(onTime.split("| Atraso máximo do gerador |")).toHaveLength(2); // only the open phase has the row
  expect(onTime).not.toContain("O gerador atrasou");
  const late = renderReport(
    result({
      phases: [
        phase("L-1 aberto", {
          mode: "open",
          params: "1000 req/s",
          scheduleLagMs: 6_480,
        }),
      ],
    }),
  );
  expect(late).toContain("| Atraso máximo do gerador | 6480.0 ms |");
  expect(late).toContain(
    "**O gerador atrasou até 6.5 s em relação ao plano nesta fase: os percentis incluem esse atraso, que é do gerador e não do serviço.**",
  );
});

// Between two phases the generator waits for the outbox to be up to date, so that each phase is of its own load. How long that took is a
// result of the phase that left the outbox behind, and it is printed with it.
test("a phase says how long the outbox took to be up to date again after it, when that was measured", () => {
  const md = renderReport(
    result({
      phases: [
        phase("a", {
          server: { lockConflicts: 0, maxOutboxLagS: 1, outboxDrainS: 0.26 },
        }),
        phase("b", {
          server: { lockConflicts: 0, maxOutboxLagS: 46, outboxDrainS: 31.44 },
        }),
        phase("c", {
          server: {
            lockConflicts: 0,
            maxOutboxLagS: 300,
            outboxDrainS: Number.NaN,
          },
        }),
        phase("d"),
      ],
    }),
  );
  expect(md).toContain("| Outbox em dia depois da fase | 0.3 s |");
  expect(md).toContain("| Outbox em dia depois da fase | 31.4 s |");
  expect(md).toContain(
    "| Outbox em dia depois da fase | não ficou em dia no tempo de espera |",
  );
  expect(md.split("| Outbox em dia depois da fase |")).toHaveLength(4); // the phase that was not measured has no row
});
