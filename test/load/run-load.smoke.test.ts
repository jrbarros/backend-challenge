import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadResult } from "./lib/report";

// The tool, as a person runs it: a process, with flags, files in the places it was told and an exit code.
async function runCli(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  const started = performance.now();
  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      "test/load/run-load.ts",
      "--profile",
      "smoke",
      "--stub",
      "--out",
      join(dir, "LOAD-TEST.md"),
      "--results-dir",
      join(dir, "results"),
      ...args,
    ],
    {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const files = readdirSync(join(dir, "results"));
  return {
    out,
    err,
    code,
    seconds: (performance.now() - started) / 1000,
    report: readFileSync(join(dir, "LOAD-TEST.md"), "utf8"),
    reportPath: join(dir, "LOAD-TEST.md"),
    files,
    json: JSON.parse(
      readFileSync(join(dir, "results", files[0]!), "utf8"),
    ) as LoadResult,
    jsonPath: join(dir, "results", files[0]!),
  };
}

test.concurrent(
  "smoke profile against the stub finishes in 60 s and exits 0",
  async () => {
    const r = await runCli([]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.seconds).toBeLessThan(60);
    expect(r.out).toContain(r.reportPath);
    expect(r.out).toContain(r.jsonPath);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-smoke\.json$/);
    // the twin in JSON
    expect(r.json).toMatchObject({
      profile: "smoke",
      target: "stub",
      ok: true,
      reconciliation: { ok: true, divergences: [] },
    });
    expect(r.json.phases.map((p) => p.name.slice(0, 3))).toEqual([
      "L-1",
      "L-1",
      "L-2",
      "L-3",
      "L-4",
    ]);
    for (const p of r.json.phases) {
      expect(p.requests).toBeGreaterThan(50);
      expect(p.byKind.ok).toBeGreaterThan(0);
      expect(p.errorRate).toBe(0);
      expect(p.p99).toBeGreaterThan(0);
    }
    expect(
      r.json.phases.map((p) => [
        p.mode,
        p.params,
        p.warmupMs,
        p.durationMs,
        p.cooldownMs,
      ]),
    ).toEqual([
      ["closed", "8 usuários", 1_000, 3_000, 1_000],
      ["open", "100 req/s", 1_000, 3_000, 1_000],
      ["closed", "8 usuários", 1_000, 3_000, 1_000],
      ["closed", "8 usuários", 1_000, 3_000, 1_000],
      ["closed", "8 usuários", 1_000, 3_000, 1_000],
    ]);
    expect(r.json.phases[4]!.byKind.conflict).toBeGreaterThan(0); // L-4 expects some
    expect(r.json.reconciliation.wallets).toBe(471); // 200 + 200 of L-1, 1 hot wallet, 20 of the burst, 50 of the mix
    expect(r.json.env.extra).toMatchObject({ perfil: "smoke", alvo: "stub" });
    expect(r.json.env.instances).toBe(1); // one stub, not three instances of an app
    // the report
    expect(r.report).toContain("contra o stub, não contra o sistema");
    expect(r.report).toContain("execução **VÁLIDA**");
    expect(r.report).toContain("Alvo: o stub em memória");
    expect(r.report).toContain("Perfil smoke: 5 fases. Semente do gerador: 42");
    expect(r.report).toContain("A taxa do laço aberto é fixa em 100 req/s");
    expect(r.report).toContain("## O que não se pode concluir");
    expect(r.report).not.toMatch(/NaN|undefined|\[object/);
    expect(r.report).toContain("L-4 mix com replays e conflitos");
    expect(r.report).toContain("409 (conflito esperado)");
  },
  90_000,
);

test.concurrent(
  "smoke profile exits 1 when the stub is told to duplicate an effect",
  async () => {
    const r = await runCli(["--stub-corrupt"]);
    expect(r.code).toBe(1);
    expect(r.seconds).toBeLessThan(60);
    expect(r.json).toMatchObject({ ok: false, reconciliation: { ok: false } });
    expect(r.json.reconciliation.divergences.map((d) => d.rule)).toEqual([
      "balance-matches-record",
    ]); // the system holds together; only the record of the client knows
    expect(r.report).toContain("execução **INVÁLIDA**");
    expect(r.report).toContain("balance-matches-record");
    expect(r.out).toContain(r.reportPath); // the report is written for a run that failed too: it is what says why
  },
  90_000,
);

// "Commit done, answer lost": the system applied the request and the client was told 503. A client asks again with the same key, and so does
// the tool, before it compares anything: otherwise the run is called invalid for something the system did right.
test.concurrent(
  "smoke profile against a stub that applies a request and answers 503 is a valid run: the request is sent again with its key and found applied",
  async () => {
    const r = await runCli(["--stub-lost-answer"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      ok: true,
      reconciliation: { ok: true, divergences: [] },
    });
    expect(r.json.settled).toEqual({
      asked: 1,
      alreadyApplied: 1,
      appliedNow: 0,
      rejected: 0,
      unresolved: 0,
    });
    expect(r.report).toContain("execução **VÁLIDA**");
    expect(r.report).toContain("1 requisição terminou em 503 ou sem resposta");
    expect(r.report).toContain("1 já estava aplicada");
  },
  90_000,
);
