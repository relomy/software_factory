// Option parsing and validation of `explore` and `explore publish`: the option table, the argument loop and the order of
// the checks. Private to `coordinator/explore.ts`.
import { resolve } from "node:path";
import { repositorySlug } from "../host-git.ts";
import { namesModel } from "../model-selection.ts";

export interface ExploreOptions {
  [name: string]: unknown;
  runner: string;
  deadlineMinutes: number | string;
  repositoryPath?: string;
  issue?: number | string;
  model?: string;
  provider?: string;
  codexHome?: string;
  claudeTokenFile?: string;
  stateDir?: string;
  startingCommit?: string;
  runId?: string;
}

/** The options once the checks below have passed, with the fields the run assigns later. */
export interface ParsedExploreOptions extends ExploreOptions {
  deadlineMinutes: number;
  repositoryPath: string;
  issue: number;
  branch?: string;
  exploration?: boolean;
  modelSelection?: { provider: string; model: string } | null;
  modelSelectionSource?: string;
}

export function parseExploreOptions(args: string[]) {
  const publishing = args[0] === "publish";
  if (publishing) args = args.slice(1);
  const options: ExploreOptions = { runner: "sandcastle", deadlineMinutes: 30 };
  const names: Record<string, string> = {
    "--repo": "repositoryPath",
    "--issue": "issue",
    "--runner": "runner",
    "--model": "model",
    "--provider": "provider",
    "--codex-home": "codexHome",
    "--claude-token-file": "claudeTokenFile",
    "--state-dir": "stateDir",
    "--deadline-minutes": "deadlineMinutes",
    ...(!publishing ? { "--starting-commit": "startingCommit" } : {}),
    ...(publishing ? { "--run-id": "runId" } : {}),
  };
  for (let i = 0; i < args.length; i += 2) {
    if (!names[args[i]!]) throw new Error(`Unknown Explore option: ${args[i]}`);
    if (!args[i + 1] || args[i + 1]!.startsWith("--"))
      throw new Error(`${args[i]} requires a value`);
    options[names[args[i]!]!] = args[i + 1];
  }
  options.issue = Number(options.issue);
  options.deadlineMinutes = Number(options.deadlineMinutes);
  if (
    !options.repositoryPath ||
    !Number.isInteger(options.issue) ||
    options.issue < 1
  )
    throw new Error("Explore requires --repo <checkout> and --issue <number>");
  if (
    !Number.isInteger(options.deadlineMinutes) ||
    options.deadlineMinutes < 1 ||
    options.deadlineMinutes > 120
  )
    throw new Error("--deadline-minutes must be an integer from 1 to 120");
  if (!["sandcastle", "fixture"].includes(options.runner))
    throw new Error(`Unknown runner: ${options.runner}`);
  if (
    !publishing &&
    options.runner === "sandcastle" &&
    namesModel(options) &&
    (!options.model || (options.provider !== "claude" && !options.codexHome))
  )
    throw new Error(
      options.provider === "claude"
        ? "Claude Explore requires an explicit --model"
        : "Sandcastle Explore requires --model and --codex-home",
    );
  options.repositoryPath = resolve(options.repositoryPath);
  const repo = repositorySlug(options.repositoryPath)!;
  return { publishing, options: options as ParsedExploreOptions, repo };
}
