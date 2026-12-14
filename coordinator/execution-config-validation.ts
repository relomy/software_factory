// The execution configuration of a saved run, checked where the saved record is read back for a resume or a recovery. The
// record is the coordinator's own earlier write, so every field is optional (a legacy record lacks some) and the fields it
// does hold are what `ExecutionConfig` declares. The parser keeps every other field as the record has it, so the on-disk
// format is unchanged.
import type { ModelSelection } from "./cli-options.ts";
import type { ExecutionConfig } from "./execution-inputs.ts";
import type { HandoffConfig } from "./handoff-tier.ts";
import {
  anything,
  count,
  fail,
  fields,
  flag,
  list,
  ShapeError,
  text,
  type Parse,
} from "./shape-parsers.ts";

const nullable =
  <T>(parse: Parse<T>): Parse<T | null> =>
  (value, at) =>
    value === null ? null : parse(value, at);

const number: Parse<number> = (value, at) =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : fail(at, "a number");

const textOrNull: Parse<string | null> = (value, at) =>
  value === null
    ? null
    : typeof value === "string"
      ? value
      : fail(at, "a string or null");

function modelSelection(value: unknown, at: string): ModelSelection {
  const selection = fields(value, at);
  return {
    ...selection,
    ...(selection.provider === undefined
      ? {}
      : { provider: text(selection.provider, `${at}.provider`) }),
    ...(selection.model === undefined
      ? {}
      : { model: text(selection.model, `${at}.model`) }),
  };
}

function handoffRules(value: unknown, at: string): HandoffConfig {
  const rules = fields(value, at);
  return {
    ...rules,
    lineLimit: count(rules.lineLimit, `${at}.lineLimit`),
    lintConfigPaths: list(rules.lintConfigPaths, `${at}.lintConfigPaths`, text),
    sensitivePaths: list(rules.sensitivePaths, `${at}.sensitivePaths`, text),
  };
}

// A field present in the record is parsed; an absent one stays absent.
function present<T>(
  config: Record<string, unknown>,
  key: string,
  parse: Parse<T>
): { [name: string]: T } {
  const value = config[key];
  return value === undefined
    ? {}
    : { [key]: parse(value, `executionConfig.${key}`) };
}

/** Checks a saved run's execution configuration and returns it typed (absent, or `null`, is absent), refusing a wrong field. */
export function parseExecutionConfig(
  value: unknown
): ExecutionConfig | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    const config = fields(value, "executionConfig");
    return {
      ...config,
      ...present(config, "runner", text),
      ...present(config, "provider", text),
      ...present(config, "model", textOrNull),
      ...present(config, "modelSelection", nullable(modelSelection)),
      ...present(config, "modelSelectionSource", text),
      ...present(config, "readinessOnly", flag),
      ...present(config, "checkCommands", anything),
      ...present(config, "setupCommands", anything),
      ...present(config, "factoryConfigCommit", textOrNull),
      ...present(config, "handoff", handoffRules),
      ...present(config, "authDirectory", textOrNull),
      ...present(config, "repositoryPath", textOrNull),
      ...present(config, "branch", textOrNull),
      ...present(config, "deadlineMinutes", number),
    };
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(
      `The saved execution configuration is not valid: ${error.message}`,
      { cause: error }
    );
  }
}
