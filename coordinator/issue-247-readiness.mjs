#!/usr/bin/env node

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write("Usage: node coordinator/issue-247-readiness.mjs --repo <checkout> --branch <branch> --codex-home <task-owned auth dir> [--state-dir <path>] [--deadline-minutes 1..120] [--retry-setup]\n");
  process.exit(0);
}
const options = parseArgs(process.argv.slice(2));
const stateDirectory = resolve(options.stateDir ?? join(homedir(), ".local/share/software-factory/coordinator"));
const requestDirectory = join(stateDirectory, "requests");
const taskPath = join(requestDirectory, "dk-results-issue-247-readiness.json");
const issue = JSON.parse(run("gh", ["issue", "view", "247", "--repo", "relomy/dk_results", "--json", "title,body,state,url"]));
if (issue.state !== "OPEN") throw new Error(`Expected issue #247 to remain open; found ${issue.state}`);

const issueRevision = run("git", ["hash-object", "--stdin"], { input: `${issue.title}\n\n${issue.body}` });
const request = {
  id: "dk-results-issue-247-readiness",
  title: issue.title,
  request: issue.body,
  input: { head: "", specRevision: issueRevision },
};
await mkdir(requestDirectory, { recursive: true, mode: 0o700 });
await chmod(requestDirectory, 0o700);
try {
  const prior = JSON.parse(await readFile(taskPath, "utf8"));
  if (prior.id !== request.id || prior.title !== request.title || prior.request !== request.request || prior.input?.specRevision !== request.input.specRevision) {
    throw new Error(`Issue #247 content changed since the pinned request file; inspect ${taskPath} and create a separately reviewed task identity`);
  }
  request.input.head = prior.input.head;
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  request.input.head = run("git", ["rev-parse", `${options.branch}^{commit}`], { cwd: options.repo });
  const taskJson = `${JSON.stringify(request, null, 2)}\n`;
  await writeFile(taskPath, taskJson, { mode: 0o600, flag: "wx" });
  await chmod(taskPath, 0o600);
}

const expectedHead = run("git", ["rev-parse", `${options.branch}^{commit}`], { cwd: options.repo });
if (expectedHead !== request.input.head) {
  throw new Error(`Pinned app base ${request.input.head} differs from ${options.branch} at ${expectedHead}; use the original base or prepare a new task identity`);
}
const inputDigest = createHash("sha256").update(`${request.title}\n\n${request.request}`).digest("hex");
process.stdout.write(`Issue ${issue.url}\nTask ${request.id}\nBase ${request.input.head}\nSpec ${request.input.specRevision}\nRequest SHA-256 ${inputDigest}\n`);

const cli = [
  "coordinator/cli.mjs", "run",
  "--task", taskPath,
  "--state-dir", stateDirectory,
  "--runner", "sandcastle",
  "--repo", options.repo,
  "--branch", options.branch,
  "--model", "gpt-6-luna",
  "--codex-home", options.codexHome,
  "--readiness-only",
  "--deadline-minutes", String(options.deadlineMinutes),
  ...(options.retrySetup ? ["--retry-setup", "--intervention", "Explicit retry of a proven pre-model readiness setup failure"] : []),
];
const result = spawnSync(process.execPath, cli, { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

function parseArgs(args) {
  const result = { deadlineMinutes: 15, retrySetup: false };
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--retry-setup") {
      result.retrySetup = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
    if (option === "--repo") result.repo = resolve(value);
    else if (option === "--branch") result.branch = value;
    else if (option === "--codex-home") result.codexHome = resolve(value);
    else if (option === "--state-dir") result.stateDir = resolve(value);
    else if (option === "--deadline-minutes") result.deadlineMinutes = Number(value);
    else throw new Error(`Unknown option: ${option}`);
    index += 1;
  }
  if (!result.repo || !result.branch || !result.codexHome) throw new Error("Usage: node coordinator/issue-247-readiness.mjs --repo <dk_results checkout> --branch <branch> --codex-home <task-owned auth dir> [--state-dir <path>] [--deadline-minutes 1..120] [--retry-setup]");
  if (!Number.isInteger(result.deadlineMinutes) || result.deadlineMinutes < 1 || result.deadlineMinutes > 120) throw new Error("--deadline-minutes must be an integer from 1 to 120");
  return result;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed with code ${result.status}: ${(result.stderr ?? "").trim()}`);
  return result.stdout.trim();
}
