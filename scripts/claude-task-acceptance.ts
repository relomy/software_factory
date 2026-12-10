import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.ts";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { fields, type Fields } from "../coordinator/shape-parsers.ts";
import {
  describeCleanup,
  errorFields,
  executeTask,
  induceCheckFailure,
  taskConfiguration,
  verifyTask,
} from "./claude-task-acceptance/task-run.ts";
import { isMissing } from "../coordinator/missing-file.ts";

export {
  describeCleanup,
  errorFields,
  executeTask,
  induceCheckFailure,
  taskConfiguration,
  verifyTask,
};

// The summary printed and kept in harness.json.
interface TaskSummary {
  accepted: boolean;
  requestedModel: { provider: string; model: string };
  deadlineMs: number;
  cleanupBoundMs: number;
  publication: string;
  status?: string;
  correctionCycles?: number;
  resolvedModels?: unknown[];
  cleanup?: string;
  failure?: string;
  errorType?: unknown;
  phases?: { phase: string; result: unknown }[];
  leasePresent?: boolean;
}

// The content parts of a line of a native Claude session, as the shell witness reads them. A line must be a JSON
// object; a message without an array of content has no parts.
function sessionParts(line: string): Fields[] {
  const message: unknown = fields(JSON.parse(line), "session line").message;
  const content: unknown =
    typeof message === "object" && message !== null && "content" in message
      ? message.content
      : undefined;
  return Array.isArray(content)
    ? content.filter(
        (part): part is Fields => typeof part === "object" && part !== null
      )
    : [];
}

async function main() {
  const [token] = process.argv.slice(2);
  if (!token || process.argv.length !== 3 || !token.startsWith("/"))
    throw new Error(
      "Usage: node scripts/claude-task-acceptance.ts /absolute/private/token-file"
    );
  if (process.platform !== "darwin") throw new Error("macOS Seatbelt required");
  process.umask(0o077);
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  assert.ok(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      info.uid === process.getuid?.()
  );
  const root = await mkdtemp(join(parent, "task-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        source,
        "-c",
        "user.name=Acceptance",
        "-c",
        "user.email=acceptance@example.invalid",
        ...args,
      ],
      { encoding: "utf8", env: gitChildEnv() }
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  await writeFile(
    join(source, "README.md"),
    "Disposable local acceptance repository.\n"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize acceptance");
  const head = git("rev-parse", "HEAD");
  const task = {
    id: "claude-task-acceptance",
    title: "Add greeting",
    request:
      "Add greeting.txt containing hello and commit the change. Do not access credentials or network.",
    input: { head },
  };
  const config = taskConfiguration({ task, source, root, token });
  const selection = config.runner.modelSelection;
  const runner = new SandcastlePhaseRunner(config.runner);
  const wrapped = induceCheckFailure(runner);
  let summary: TaskSummary = {
    accepted: false,
    requestedModel: selection,
    deadlineMs: 240000,
    cleanupBoundMs: 30000,
    publication: "disabled; source has no remote",
  };
  let outcome: Awaited<ReturnType<typeof executeTask>> | undefined;
  try {
    const state = await executeTask({
      task,
      runner: wrapped,
      root,
      source,
      signal: AbortSignal.timeout(240000),
      execution: config.execution,
    });
    outcome = state;
    summary.status = state.status;
    summary.correctionCycles = state.correctionCycles;
    verifyTask(state, wrapped.calls);
    assert.ok(state.runRepository, "the run recorded its run repository");
    const correctedFile = execFileSync(
      "git",
      [
        "-C",
        state.runRepository.repositoryPath,
        "show",
        `${state.currentHead}:correction.txt`,
      ],
      { encoding: "utf8", env: gitChildEnv() }
    );
    assert.equal(correctedFile.trim(), "corrected");
    let shellWitness = false;
    for (const phase of ["implementation", "correction", "review"]) {
      const item = wrapped.evidence.find((entry) => entry.phase === phase);
      assert.equal(
        item?.resolvedModel?.status,
        "known",
        `${phase} requires native model identity`
      );
      assert.equal(item.resolvedModel.model, selection.model);
      assert.equal(item.promptEvidence?.form, "native-session");
      assert.ok(
        item.promptEvidence.sessionId && item.promptEvidence.sessionPath
      );
      assert.deepEqual(item.modelSelection, selection);
      assert.ok(
        typeof item.session === "string",
        `${phase} requires its session transcript`
      );
      const parts = item.session
        .split("\n")
        .filter(Boolean)
        .flatMap(sessionParts);
      const toolIds = parts
        .filter((part) => part.type === "tool_use" && part.name === "Bash")
        .map((part) => part.id);
      if (
        parts.some(
          (part) =>
            part.type === "tool_result" &&
            !part.is_error &&
            toolIds.includes(part.tool_use_id)
        )
      )
        shellWitness = true;
    }
    assert.ok(shellWitness, "successful native Bash tool result required");
    summary = {
      ...summary,
      accepted: true,
      status: state.status,
      correctionCycles: state.correctionCycles,
      resolvedModels: wrapped.evidence.map(({ phase, resolvedModel }) => ({
        phase,
        resolvedModel,
      })),
      cleanup: "engine close returned; descendant termination unconfirmed",
    };
  } catch (error) {
    summary.failure =
      "Run or validation failed; inspect private state and diagnostics.";
    const failure = errorFields(error);
    summary.errorType = failure.name;
    await writeFile(
      join(root, "validation-error.json"),
      JSON.stringify({ name: failure.name, message: failure.message }, null, 2),
      { mode: 0o600 }
    );
    process.exitCode = 1;
  } finally {
    summary.phases = wrapped.calls.map(({ phase, actual }) => ({
      phase,
      result: actual.result,
    }));
    summary.resolvedModels = wrapped.evidence.map(
      ({ phase, resolvedModel }) => ({
        phase,
        model: resolvedModel?.model ?? null,
        status: resolvedModel?.status ?? null,
      })
    );
    summary.leasePresent = await access(
      join(root, "state", "active-task.lock")
    ).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (isMissing(error)) return false;
        throw error;
      }
    );
    summary.cleanup = describeCleanup(outcome);
    await writeFile(
      join(root, "harness.json"),
      JSON.stringify(
        { summary, calls: wrapped.calls, evidence: wrapped.evidence },
        null,
        2
      ),
      { mode: 0o600 }
    );
    console.log(JSON.stringify({ ...summary, privateEvidence: root }, null, 2));
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
