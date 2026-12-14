import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

interface ReportedMutant {
  status: string;
  id?: string;
  location?: unknown;
  replacement?: string;
}

interface MutationReport {
  files: Record<string, { mutants: ReportedMutant[] }>;
}

interface OutputSink {
  stdout: { write(chunk: unknown): unknown };
  stderr: { write(chunk: unknown): unknown };
}

interface RunSummary {
  status?: string;
  mode?: string;
  message?: string;
  assessedCommit?: string;
  comparisonBase?: string | null;
  snapshotDigest?: string;
  paths?: string[];
  files?: string[];
  score?: number;
  killed?: number;
  survived?: number;
  uncovered?: number;
  invalid?: number;
  timedOut?: number;
  infrastructure?: number;
  coverage?: string;
  elapsedMs?: number;
  undetected?: unknown[];
}

export function assessReport(report: MutationReport) {
  const counts = {
    killed: 0,
    survived: 0,
    uncovered: 0,
    invalid: 0,
    timedOut: 0,
    infrastructure: 0,
  };
  const categories: Record<string, keyof typeof counts> = {
    Killed: "killed",
    Survived: "survived",
    NoCoverage: "uncovered",
    CompileError: "invalid",
    Timeout: "timedOut",
  };
  for (const file of Object.values(report.files)) {
    for (const mutant of file.mutants)
      counts[categories[mutant.status] ?? "infrastructure"]++;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const score = total ? (100 * counts.killed) / total : 0;
  return {
    ...counts,
    total,
    score,
    passed:
      total > 0 &&
      score >= 80 &&
      counts.invalid === 0 &&
      counts.timedOut === 0 &&
      counts.infrastructure === 0,
  };
}

export async function evaluate(
  output: string,
  { cwd, sink = process }: { cwd?: string; sink?: OutputSink } = {},
) {
  const child = spawn("npm", ["run", "test:unit"], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (chunk) => {
    text += chunk;
    sink.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    text += chunk;
    sink.stderr.write(chunk);
  });
  const { code, signal } = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((done) => {
    child.on("error", () => done({ code: null, signal: "spawn-error" }));
    child.on("close", (exitCode, exitSignal) =>
      done({ code: exitCode, signal: exitSignal }),
    );
  });
  const kind = baselineKind(text, code, signal);
  writeFileSync(output, JSON.stringify({ kind }) + "\n");
  return kind;
}

// Accept a native TAP summary or the repository's tests-only summary reporter.
export function baselineKind(
  text: string,
  code: number | null,
  signal: string | null,
) {
  const summary =
    /^tests (\d+) · pass (\d+) · fail (\d+) · skipped \d+ · todo \d+(?: · cancelled (\d+))?$/m.exec(
      text,
    ) ??
    /^# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)/m.exec(
      text,
    );
  const valid =
    !signal &&
    summary &&
    Number(summary[1]) > 0 &&
    Number(summary[4] ?? 0) === 0;
  return valid &&
    code === 0 &&
    Number(summary[2]) > 0 &&
    Number(summary[3]) === 0
    ? "passed"
    : valid && code === 1 && Number(summary[3]) > 0
      ? "test-failure"
      : "infrastructure";
}

export function assertReportedFiles(
  report: MutationReport,
  selected: string[],
) {
  const reported = Object.keys(report.files);
  if (
    reported.some((path) => !selected.includes(path)) ||
    selected.some((path) => !reported.includes(path))
  ) {
    throw new Error(
      "Mutation report target files differ from the selected files",
    );
  }
}

export function undetectedMutations(report: MutationReport) {
  return Object.entries(report.files).flatMap(([path, file]) =>
    file.mutants
      .filter((mutant) => ["Survived", "NoCoverage"].includes(mutant.status))
      .map((mutant) => ({
        path,
        id: mutant.id,
        status: mutant.status,
        location: mutant.location,
        replacement: mutant.replacement,
      })),
  );
}

export function summaryMarkdown(result: RunSummary) {
  const outcome =
    result.message ??
    `Score: ${result.score?.toFixed(2)}%; killed ${result.killed}, survived ${result.survived}, uncovered ${result.uncovered}, invalid ${result.invalid}, timed out ${result.timedOut}, infrastructure ${result.infrastructure}.`;
  const mode = result.mode ? `Mode: ${result.mode}\n` : "";
  const paths = result.paths
    ? `Explicit paths: ${JSON.stringify(result.paths)}\n`
    : "";
  return `Mutation gate: ${result.status}\n\n${mode}Assessed commit: ${result.assessedCommit}\nComparison base: ${result.comparisonBase ?? "none"}\nSnapshot SHA-256: ${result.snapshotDigest}\n${paths}\nSelected files: ${JSON.stringify(result.files)}\n\n${outcome}\n\nCoverage: ${result.coverage}\nElapsed: ${result.elapsedMs}ms\n\nSurviving/uncovered mutations (first 20; full detail in mutations.json):\n\n\`\`\`json\n${JSON.stringify(result.undetected?.slice(0, 20) ?? [], null, 2)}\n\`\`\`\n`;
}
