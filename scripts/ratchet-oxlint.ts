// Ratchet source one: oxlint. Parses `oxlint --format json` and reports each
// diagnostic as a {file, rule} pair; the rule id is oxlint's own code, for
// example `eslint(max-lines)`. The runner is injected so tests need no oxlint.
import type { Source, Violation } from "./ratchet.ts";

export function parseOxlintJson(output: string): Violation[] {
  const parsed: unknown = JSON.parse(output);
  const diagnostics =
    typeof parsed === "object" && parsed !== null && "diagnostics" in parsed
      ? parsed.diagnostics
      : undefined;
  if (!Array.isArray(diagnostics)) {
    throw new Error("oxlint output has no diagnostics array");
  }
  return diagnostics.map((diagnostic: unknown) => {
    const { filename, code } = (diagnostic ?? {}) as Record<string, unknown>;
    if (typeof filename !== "string" || typeof code !== "string") {
      throw new Error(
        `oxlint diagnostic lacks a filename or code: ${JSON.stringify(diagnostic)}`
      );
    }
    return { file: filename, rule: code };
  });
}

// `run` executes oxlint with the given arguments and returns its stdout. A
// non-zero exit only means diagnostics were found, so `run` must not throw for it.
export type OxlintRun = (args: string[]) => string;

export function oxlintSource(options: {
  config: string;
  run: OxlintRun;
}): Source {
  return (files) => {
    if (files?.length === 0) {
      return [];
    }
    const targets = files === undefined ? ["."] : [...files];
    return parseOxlintJson(
      options.run(["-c", options.config, "--format", "json", ...targets])
    );
  };
}
