// The target repository's `.factory.json`, read from a commit (never the working tree) and strictly validated.
//
//   loadFactoryConfig({ commit }, { readFileAtCommit }) -> { setup: string[], checks: string[], handoff }
//
// `readFileAtCommit({ commit, path })` resolves to the file's text, or undefined when the commit has no such
// file. Adapters: `gitFileReader` (git, host-side) and `memoryFileReader` (factory-config-fake.ts).
// Every problem throws one error type whose message names the file, the short commit and the field.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";
import { DEFAULT_HANDOFF_CONFIG, type HandoffConfig } from "./handoff-tier.ts";

export const FACTORY_CONFIG_PATH = ".factory.json";
const KNOWN_FIELDS = new Set(["setup", "checks", "handoff"]);

// Resolves to the file text at `commit`, or undefined when its tree has no such path.
export type ReadFileAtCommit = (file: {
  commit: string;
  path: string;
}) => Promise<string | undefined>;

// Why a config could not be used, as a closed code a caller can report without echoing the problem text.
export type FactoryConfigProblem = "invalid-json" | "unknown-field" | "invalid";

export class FactoryConfigError extends Error {
  readonly reason: FactoryConfigProblem;
  constructor(message: string, reason: FactoryConfigProblem) {
    super(message);
    this.name = "FactoryConfigError";
    this.reason = reason;
  }
}

type Fail = (problem: string, reason: FactoryConfigProblem) => never;

function strings(
  fail: Fail,
  field: string,
  value: unknown,
  { nonEmpty = false } = {},
): string[] {
  if (!Array.isArray(value) || (nonEmpty && value.length === 0))
    fail(
      `"${field}" must be ${nonEmpty ? "a non-empty" : "an"} array of non-blank strings`,
      "invalid",
    );
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "")
      fail(`"${field}[${index}]" must be a non-blank string`, "invalid");
  });
  return value;
}

// The one check of the handoff tier rules (handoff-tier.ts), for .factory.json and for a saved run. `name` is the
// section's name in a problem; `defaults` supplies the fields the section may leave out. An unknown field is refused,
// so a typo cannot silently disable a rule.
export function parseHandoffRules(
  value: unknown,
  name: string,
  fail: Fail,
  defaults: Partial<HandoffConfig> = {},
): HandoffConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(`"${name}" must be a JSON object`, "invalid");
  const section: Record<string, unknown> = { ...defaults, ...value };
  for (const key of Object.keys(section))
    if (!Object.hasOwn(DEFAULT_HANDOFF_CONFIG, key))
      fail(`unknown field "${name}.${key}"`, "unknown-field");
  const { lineLimit } = section;
  if (!Number.isSafeInteger(lineLimit) || (lineLimit as number) < 1)
    fail(`"${name}.lineLimit" must be a positive whole number`, "invalid");
  const patterns = (key: "lintConfigPaths" | "sensitivePaths") =>
    strings(fail, `${name}.${key}`, section[key]);
  return {
    lineLimit: lineLimit as number,
    lintConfigPaths: patterns("lintConfigPaths"),
    sensitivePaths: patterns("sensitivePaths"),
  };
}

export async function loadFactoryConfig(
  { commit }: { commit: string },
  { readFileAtCommit }: { readFileAtCommit: ReadFileAtCommit },
) {
  const fail: Fail = (problem, reason) => {
    throw new FactoryConfigError(
      `${FACTORY_CONFIG_PATH} at ${commit.slice(0, 7)}: ${problem}`,
      reason,
    );
  };
  const text = await readFileAtCommit({ commit, path: FACTORY_CONFIG_PATH });
  if (text === undefined) fail("file is missing", "invalid");
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(text);
  } catch (error) {
    fail(`not valid JSON (${(error as Error).message})`, "invalid-json");
  }
  if (config === null || typeof config !== "object" || Array.isArray(config))
    fail("must be a JSON object", "invalid");
  for (const key of Object.keys(config))
    if (!KNOWN_FIELDS.has(key)) fail(`unknown field "${key}"`, "unknown-field");

  return {
    setup:
      config.setup === undefined ? [] : strings(fail, "setup", config.setup),
    checks: strings(fail, "checks", config.checks, { nonEmpty: true }),
    handoff:
      config.handoff === undefined
        ? DEFAULT_HANDOFF_CONFIG
        : parseHandoffRules(
            config.handoff,
            "handoff",
            fail,
            DEFAULT_HANDOFF_CONFIG,
          ),
  };
}

// `readFileAtCommit` over the source checkout's git data, on the host. A commit git cannot resolve throws
// (it is not a missing file); only a commit whose tree lacks the path resolves to undefined.
export function gitFileReader({
  repositoryPath,
}: {
  repositoryPath: string;
}): ReadFileAtCommit {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
  return async ({ commit, path }) => {
    // `ls-tree` names the blob (empty output = no such path); `cat-file` reads it by id, not by name.
    const entry = git([
      "ls-tree",
      "--format=%(objectname)",
      commit,
      "--",
      path,
    ]);
    const blob = entry.trim();
    return blob ? git(["cat-file", "blob", blob]) : undefined;
  };
}
