// Ratchet source one: oxlint. Parses `oxlint --format json` and reports every
// diagnostic as a violation, whatever its severity: the ratchet treats warnings
// exactly like errors. The rule id is oxlint's own code, for example
// `eslint(max-lines)`. The runner is injected so tests need no oxlint.
import type { Source, Violation } from "./ratchet.ts";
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

export function parseOxlintJson(output: string, root?: string): Violation[] {
  const parsed: unknown = JSON.parse(output);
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
      typeof code !== "string" ||
      typeof message !== "string"
    ) {
      throw new Error(
        `oxlint diagnostic lacks a filename, code or message: ${JSON.stringify(diagnostic)}`
      );
    }
    const file =
      root && isAbsolute(filename) ? relative(root, filename) : filename;
    const { line, column } = position(fields);
    return { file, rule: code, message, line, column };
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
      options.root
    );
  };
}
