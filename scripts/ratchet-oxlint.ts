// Ratchet source one: oxlint. Parses `oxlint --format json` and reports every
// diagnostic as a violation, whatever its severity: the ratchet treats warnings
// exactly like errors. The rule id is oxlint's own code, for example
// `test/count`. A diagnostic with no code is a syntax error and gets
// `syntaxErrorRule`. The runner is injected so tests need no oxlint.
import { syntaxErrorRule, type Source, type Violation } from "./ratchet.ts";
import { isAbsolute, relative } from "node:path";

function position(diagnostic: Record<string, unknown>): {
  line: number;
  column: number;
} {
  const { labels } = diagnostic;
  const first: unknown = Array.isArray(labels) ? labels[0] : undefined;
  const span = (first as { span?: Record<string, unknown> } | undefined)?.span;
  return {
    line: typeof span?.line === "number" ? span.line : 1,
    column: typeof span?.column === "number" ? span.column : 1,
  };
}

// How much of non-JSON output an error quotes: enough to show what oxlint printed.
const quotedStartLength = 200;

export function parseOxlintJson(output: string, root?: string): Violation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    // Such as "No files found to lint." when a path matched nothing.
    throw new Error(
      `oxlint output is not JSON: ${JSON.stringify(output.slice(0, quotedStartLength))}`,
    );
  }
  const diagnostics =
    typeof parsed === "object" && parsed !== null && "diagnostics" in parsed
      ? parsed.diagnostics
      : undefined;
  if (!Array.isArray(diagnostics)) {
    throw new Error("oxlint output has no diagnostics array");
  }
  return diagnostics.map((diagnostic: unknown) => {
    const fields = (diagnostic ?? {}) as Record<string, unknown>;
    const { filename, code, message } = fields;
    if (
      typeof filename !== "string" ||
      (code !== undefined && typeof code !== "string") ||
      typeof message !== "string"
    ) {
      throw new Error(
        `oxlint diagnostic lacks a filename or message: ${JSON.stringify(diagnostic)}`,
      );
    }
    const file =
      root && isAbsolute(filename) ? relative(root, filename) : filename;
    const { line, column } = position(fields);
    // oxlint 1.94.0 gives a syntax error a message, filename and labels but no
    // code; the capture is test-support/oxlint-syntax-error.json.
    return { file, rule: code ?? syntaxErrorRule, message, line, column };
  });
}

// `run` executes oxlint with the given arguments and returns its stdout. A
// non-zero exit only means diagnostics were found, so `run` must not throw for it.
export type OxlintRun = (args: string[]) => string;

export function oxlintSource(options: {
  run: OxlintRun;
  root?: string;
}): Source {
  return (files) => {
    if (files?.length === 0) {
      return [];
    }
    const targets = files === undefined ? ["."] : [...files];
    return parseOxlintJson(
      options.run(["--format", "json", ...targets]),
      options.root,
    );
  };
}

// Test-only seam. The ratchet CLI tests run dozens of type-aware oxlint
// processes, and a single oxlint thread costs about 45% less CPU for the same
// diagnostics on their small fixtures. They set `RATCHET_OXLINT_THREADS=1`;
// `npm run lint`, the pre-commit hook and CI do not, and then oxlint keeps its
// own default.
export function oxlintThreadArgs(env: NodeJS.ProcessEnv): string[] {
  const threads = env.RATCHET_OXLINT_THREADS;
  if (threads === undefined) {
    return [];
  }
  if (!/^[1-9][0-9]*$/.test(threads)) {
    throw new Error(
      `RATCHET_OXLINT_THREADS must be a positive integer, got ${JSON.stringify(threads)}`,
    );
  }
  return ["--threads", threads];
}
