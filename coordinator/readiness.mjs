import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireLease, releaseLease } from "./engine.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const defaultStatePath = () => join(homedir(), ".local/share/software-factory/coordinator");
const readinessResultLabel = "needs-human";
const readinessRequestLabel = "agent:readiness";

export async function runReadinessCommand(args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("Usage: node coordinator/cli.mjs readiness --repo <checkout> --issue <number> --branch <branch> --codex-home <task-owned auth dir> [options]\n       node coordinator/cli.mjs readiness publish --repo <checkout> --issue <number> --task-id <id> [options]\n");
    return;
  }
  const action = args[0] === "publish" ? "publish" : "run";
  const options = parseArgs(action === "publish" ? args.slice(1) : args, action === "publish");
  const stateDirectory = resolve(options.stateDir ?? defaultStatePath());
  const repository = repositorySlug(options.repo);
  const issue = fetchIssue(repository, options.issue);
  const taskId = options.taskId ?? readinessTaskId(repository, options.issue);

  if (action === "publish") {
    const statePath = join(stateDirectory, `${taskId}.json`);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (state.status !== "needs-human" || !state.questions?.length) {
      throw new Error(`Task ${taskId} has no completed needs-human questions to publish`);
    }
    const publication = await reconcileReadinessPublication({
      stateDirectory,
      taskId,
      repository,
      issueNumber: options.issue,
      issue,
      state,
      github: githubClient,
    });
    process.stdout.write(`${JSON.stringify(publication, null, 2)}\n`);
    return;
  }

  if (issue.state !== "OPEN") throw new Error(`Expected issue #${options.issue} to remain open; found ${issue.state}`);
  const issueRevision = run("git", ["hash-object", "--stdin"], { input: `${issue.title}\n\n${issue.body}` });
  const request = {
    id: taskId,
    title: issue.title,
    request: issue.body,
    input: { head: "", specRevision: issueRevision },
  };
  const requestDirectory = join(stateDirectory, "requests");
  const taskPath = join(requestDirectory, `${taskId}.json`);
  await mkdir(requestDirectory, { recursive: true, mode: 0o700 });
  await chmod(requestDirectory, 0o700);
  try {
    const prior = JSON.parse(await readFile(taskPath, "utf8"));
    if (prior.id !== request.id || prior.title !== request.title || prior.request !== request.request || prior.input?.specRevision !== request.input.specRevision) {
      throw new Error(`Issue #${options.issue} content changed since the pinned request file; inspect ${taskPath} and create a separately reviewed task identity`);
    }
    request.input.head = prior.input.head;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    request.input.head = run("git", ["rev-parse", `${options.branch}^{commit}`], { cwd: options.repo });
    await writeFile(taskPath, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(taskPath, 0o600);
  }

  const expectedHead = run("git", ["rev-parse", `${options.branch}^{commit}`], { cwd: options.repo });
  if (expectedHead !== request.input.head) throw new Error(`Pinned app base ${request.input.head} differs from ${options.branch} at ${expectedHead}; use the original base or prepare a new task identity`);
  const inputDigest = createHash("sha256").update(`${request.title}\n\n${request.request}`).digest("hex");
  process.stdout.write(`Issue ${issue.url}\nTask ${request.id}\nBase ${request.input.head}\nSpec ${request.input.specRevision}\nRequest SHA-256 ${inputDigest}\n`);
  const cli = [
    "coordinator/cli.mjs", "run", "--task", taskPath, "--state-dir", stateDirectory,
    "--runner", "sandcastle", "--repo", options.repo, "--branch", options.branch,
    "--model", options.model, "--codex-home", options.codexHome, "--readiness-only",
    "--deadline-minutes", String(options.deadlineMinutes),
    ...(options.retrySetup ? ["--retry-setup", "--intervention", "Explicit retry of a proven pre-model readiness setup failure"] : []),
  ];
  const result = spawnSync(process.execPath, cli, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

export async function reconcileReadinessPublication({ stateDirectory, taskId, repository, issueNumber, issue, state, github }) {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lease = await acquireLease(stateDirectory, taskId);
  try {
    return await reconcileReadinessPublicationUnderLease({ stateDirectory, taskId, repository, issueNumber, issue, state, github });
  } finally {
    await releaseLease(lease, taskId);
  }
}

async function reconcileReadinessPublicationUnderLease({ stateDirectory, taskId, repository, issueNumber, issue, state, github }) {
  const history = state.history.filter((entry) => entry.phase === "readiness" && entry.status === "completed");
  if (!history.length) throw new Error(`Task ${taskId} has no completed readiness attempt`);
  const last = history.at(-1);
  const identity = `${taskId}/readiness-${last.attempt}`;
  const marker = `<!-- software-factory-readiness:${identity} -->`;
  const attemptPublicationPath = join(stateDirectory, `publication-${taskId}-readiness-${last.attempt}.json`);
  const legacyPublicationPath = join(stateDirectory, `publication-${taskId}.json`);
  const attemptPublication = await readJsonIfExists(attemptPublicationPath);
  const legacyPublication = await readJsonIfExists(legacyPublicationPath);
  const hasMatchingLegacyPublication = legacyPublication?.identity === identity;
  const publicationPath = attemptPublication ? attemptPublicationPath : hasMatchingLegacyPublication ? legacyPublicationPath : attemptPublicationPath;
  const previousPublication = attemptPublication ?? (hasMatchingLegacyPublication ? legacyPublication : null);
  const publication = previousPublication ?? {
    taskId, attempt: last.attempt, identity, repository, issueNumber,
    status: "pending", createdAt: new Date().toISOString(),
  };
  if (publication.identity !== identity || publication.repository !== repository || publication.issueNumber !== issueNumber) {
    throw new Error(`Publication record identity mismatch at ${publicationPath}`);
  }
  const createdResultLabelThisAttempt = await github.ensureLabel?.(repository, readinessResultLabel) ?? false;
  const resultLabelCreated = Boolean(previousPublication?.labels?.resultLabelCreated || createdResultLabelThisAttempt);
  publication.labels = { resultLabel: readinessResultLabel, resultLabelCreated, status: "label-available" };
  await writePrivateJson(publicationPath, publication);
  const comments = await github.listComments(repository, issueNumber);
  let comment = comments.find((candidate) => candidate.body.includes(marker));
  if (!comment) {
    const body = `${marker}\n### Readiness questions\n\n${state.questions.map((question) => `- ${question}`).join("\n")}\n\nPlease answer these questions before implementation proceeds.`;
    comment = await github.createComment(repository, issueNumber, body);
    publication.comment = { url: comment.html_url ?? comment.url, createdAt: comment.createdAt ?? comment.created_at, id: comment.id };
    publication.status = "comment-posted";
    await writePrivateJson(publicationPath, publication);
  } else {
    publication.comment = { url: comment.html_url ?? comment.url, createdAt: comment.createdAt ?? comment.created_at, id: comment.id };
    publication.status = "comment-reconciled";
    await writePrivateJson(publicationPath, publication);
  }

  const before = await github.getIssue(repository, issueNumber);
  const labelsBefore = before.labels.map(({ name }) => name);
  if (!labelsBefore.includes(readinessResultLabel)) await github.addLabel(repository, issueNumber, readinessResultLabel);
  const hasRequestLabel = labelsBefore.includes(readinessRequestLabel);
  if (hasRequestLabel) await github.removeLabel(repository, issueNumber, readinessRequestLabel);
  const after = await github.getIssue(repository, issueNumber);
  publication.labels = {
    before: labelsBefore,
    resultLabel: readinessResultLabel,
    resultLabelCreated,
    addedResultLabel: !labelsBefore.includes(readinessResultLabel),
    requestLabel: readinessRequestLabel,
    removedRequestLabel: hasRequestLabel,
    final: after.labels.map(({ name }) => name),
  };
  publication.status = "published";
  publication.completedAt = new Date().toISOString();
  await writePrivateJson(publicationPath, publication);
  return publication;
}

function githubClient() {
  throw new Error("githubClient must be used through bound methods");
}
githubClient.listComments = (repo, number) => JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments?per_page=100`])).flat();
githubClient.ensureLabel = (repo, label) => {
  const existing = JSON.parse(run("gh", ["label", "list", "--repo", repo, "--limit", "1000", "--json", "name"]));
  if (existing.some(({ name }) => name === label)) return false;
  run("gh", ["label", "create", label, "--repo", repo, "--color", "ededed"]);
  return true;
};
githubClient.createComment = async (repo, number, body) => {
  run("gh", ["issue", "comment", String(number), "--repo", repo, "--body", body]);
  const marker = body.match(/<!-- software-factory-readiness:([^ ]+) -->/)?.[1];
  const comments = await githubClient.listComments(repo, number);
  const comment = comments.find((candidate) => marker && candidate.body.includes(`<!-- software-factory-readiness:${marker} -->`));
  if (!comment) throw new Error(`GitHub accepted the issue comment but it could not be reconciled by marker ${marker}`);
  return { id: comment.id, url: comment.html_url ?? comment.url, created_at: comment.createdAt ?? comment.created_at };
};
githubClient.getIssue = (repo, number) => JSON.parse(run("gh", ["issue", "view", String(number), "--repo", repo, "--json", "labels"]));
githubClient.addLabel = (repo, number, label) => run("gh", ["issue", "edit", String(number), "--repo", repo, "--add-label", label]);
githubClient.removeLabel = (repo, number, label) => run("gh", ["issue", "edit", String(number), "--repo", repo, "--remove-label", label]);

function parseArgs(args, publish = false) {
  const options = { deadlineMinutes: 15, retrySetup: false, issue: undefined, model: "gpt-6-luna" };
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--retry-setup") { options.retrySetup = true; continue; }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
    if (option === "--repo") options.repo = resolve(value);
    else if (option === "--issue") options.issue = Number(value);
    else if (option === "--branch") options.branch = value;
    else if (option === "--codex-home") options.codexHome = resolve(value);
    else if (option === "--state-dir") options.stateDir = resolve(value);
    else if (option === "--task-id") options.taskId = value;
    else if (option === "--model") options.model = value;
    else if (option === "--deadline-minutes") options.deadlineMinutes = Number(value);
    else throw new Error(`Unknown option: ${option}`);
    index += 1;
  }
  if (!options.repo || !Number.isSafeInteger(options.issue) || options.issue < 1) throw new Error("Usage: node coordinator/cli.mjs readiness [publish] --repo <checkout> --issue <number> [--branch <branch> --codex-home <task-owned auth dir>] [--state-dir <path>] [--task-id <id>]");
  if (options.taskId && !/^[A-Za-z0-9._-]+$/.test(options.taskId)) throw new Error("--task-id may contain only letters, numbers, dot, underscore, and hyphen");
  if (!publish && (!options.branch || !options.codexHome)) throw new Error("Readiness execution requires --branch and --codex-home");
  if (!Number.isInteger(options.deadlineMinutes) || options.deadlineMinutes < 1 || options.deadlineMinutes > 120) throw new Error("--deadline-minutes must be an integer from 1 to 120");
  return options;
}

export function readinessTaskId(repository, issueNumber) {
  return `github-${repository.replaceAll("/", "-")}-issue-${issueNumber}-readiness`;
}

function repositorySlug(repoPath) {
  const remote = run("git", ["remote", "get-url", "origin"], { cwd: repoPath });
  const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
  if (!match) throw new Error(`Could not infer GitHub owner/repository from origin: ${remote}`);
  return match[1];
}

function fetchIssue(repository, number) {
  return JSON.parse(run("gh", ["issue", "view", String(number), "--repo", repository, "--json", "number,title,body,state,url,labels,comments"]));
}

async function readJsonIfExists(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

async function writePrivateJson(path, value) {
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed with code ${result.status}: ${(result.stderr ?? "").trim()}`);
  return result.stdout.trim();
}
