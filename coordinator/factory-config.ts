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

export class FactoryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryConfigError";
  }
}

export async function loadFactoryConfig(
  { commit }: { commit: string },
  { readFileAtCommit }: { readFileAtCommit: ReadFileAtCommit }
) {
  const fail: (problem: string) => never = (problem) => {
    throw new FactoryConfigError(
      `${FACTORY_CONFIG_PATH} at ${commit.slice(0, 7)}: ${problem}`
    );
  };
  const text = await readFileAtCommit({ commit, path: FACTORY_CONFIG_PATH });
  if (text === undefined) fail("file is missing");
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(text);
  } catch (error) {
    fail(`not valid JSON (${(error as Error).message})`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config))
    fail("must be a JSON object");
  for (const key of Object.keys(config))
    if (!KNOWN_FIELDS.has(key)) fail(`unknown field "${key}"`);

  const strings = (
    field: string,
    value: unknown,
    { required }: { required: boolean }
  ): string[] => {
    if (value === undefined && !required) return [];
    const kind = required ? "non-empty array" : "array";
    if (!Array.isArray(value) || (required && value.length === 0))
      fail(`"${field}" must be a ${kind} of non-blank strings`);
    value.forEach((entry, index) => {
      if (typeof entry !== "string" || entry.trim() === "")
        fail(`"${field}[${index}]" must be a non-blank string`);
    });
    return value;
  };
  // The repository's tier rules (handoff-tier.ts). An absent field takes its default; an unknown one is refused, so
  // a typo cannot silently disable a rule.
  const handoffRules = (value: unknown): HandoffConfig => {
    if (value === undefined) return DEFAULT_HANDOFF_CONFIG;
    if (value === null || typeof value !== "object" || Array.isArray(value))
      fail('"handoff" must be a JSON object');
    const section = value as Record<string, unknown>;
    for (const key of Object.keys(section))
      if (!Object.hasOwn(DEFAULT_HANDOFF_CONFIG, key))
        fail(`unknown field "handoff.${key}"`);
    const { lineLimit = DEFAULT_HANDOFF_CONFIG.lineLimit } = section;
    if (!Number.isSafeInteger(lineLimit) || (lineLimit as number) < 1)
      fail('"handoff.lineLimit" must be a positive whole number');
    const patterns = (key: "lintConfigPaths" | "sensitivePaths") =>
      strings(`handoff.${key}`, section[key], { required: false });
    return {
      lineLimit: lineLimit as number,
      lintConfigPaths: patterns("lintConfigPaths"),
      sensitivePaths: patterns("sensitivePaths"),
    };
  };
  return {
    setup: strings("setup", config.setup, { required: false }),
    checks: strings("checks", config.checks, { required: true }),
    handoff: handoffRules(config.handoff),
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
