// Opt-in actual CLI probe, never part of npm test. No executable replacement.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.mjs";
import { closeExecution } from "../coordinator/execution-cleanup.mjs";
import { gitChildEnv } from "../coordinator/git-env.mjs";

export function verifyExploreSmoke({ result, selection, evidence, session }) {
  assert.ok(["complete", "inconclusive"].includes(result.result));
  assert.equal(evidence.length, 2, "two repair turns required");
  const id = evidence[0].promptEvidence?.sessionId;
  assert.ok(id, "native session required");
  for (const item of evidence) {
    assert.deepEqual(item.modelSelection, selection);
    assert.equal(item.promptEvidence.form, "native-session");
    assert.equal(item.promptEvidence.sessionId, id);
  }
  const tools = session
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) =>
      Array.isArray(entry.message?.content) ? entry.message.content : []
    )
    .filter(
      (part) => part.type === "tool_use" && part.name === "Bash" && part.id
    );
  assert.ok(
    session
      .filter((entry) => entry.type === "user")
      .flatMap((entry) =>
        Array.isArray(entry.message?.content) ? entry.message.content : []
      )
      .some(
        (part) =>
          part.type === "tool_result" &&
          !part.is_error &&
          tools.some((tool) => tool.id === part.tool_use_id) &&
          JSON.stringify(part.content).includes("native-shell-ok")
      ),
    "successful Bash witness result required"
  );
  assert.ok(
    session.some(
      (entry) =>
        entry.type === "user" &&
        JSON.stringify(entry.message).includes("You ended without")
    ),
    "native repair prompt required"
  );
}

async function main() {
  const [scenario, model, suppliedToken] = process.argv.slice(2);
  if (
    !["explore", "invalid-auth"].includes(scenario) ||
    !model ||
    (scenario === "explore" && !suppliedToken)
  )
    throw new Error(
      "Usage: node scripts/claude-acceptance.mjs explore <model> <private-token-file> | invalid-auth <model>"
    );
  if (process.platform !== "darwin") throw new Error("macOS Seatbelt required");
  process.umask(0o077);
  // Outside shared temp, repositories, caches and model-writable evidence storage.
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentInfo = await lstat(parent);
  assert.ok(
    parentInfo.isDirectory() &&
      !parentInfo.isSymbolicLink() &&
      !(parentInfo.mode & 0o077) &&
      parentInfo.uid === process.getuid(),
    "acceptance storage must be an owner-only operator-owned directory"
  );
  const root = await mkdtemp(join(parent, "claude-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) =>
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
    join(source, "probe.cjs"),
    "require('node:fs').writeFileSync('shell-witness.txt', 'native-shell-ok');\nconsole.log('native-shell-ok');\n"
  );
  await writeFile(
    join(source, "README.md"),
    "Disposable local acceptance repository. No remote or publication.\n"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize local acceptance");
  const head = git("rev-parse", "HEAD");
  const auth = join(root, "auth");
  await mkdir(auth, { mode: 0o700 });
  const token =
    scenario === "invalid-auth" ? join(auth, "token") : resolve(suppliedToken);
  if (scenario === "invalid-auth")
    await writeFile(token, "deliberately-invalid-acceptance-token", {
      mode: 0o600,
    });
  const selection = { provider: "claude", model };
  const runner = new SandcastlePhaseRunner({
    task: {
      id: "claude-acceptance",
      title: "Local native shell smoke",
      input: { head },
      request:
        "Investigate whether probe.cjs writes the expected native-shell-ok witness. Run node probe.cjs using your Bash tool. For this controlled acceptance experiment, on the first turn stop after your observations WITHOUT a factory-result block; when resumed with a missing-result instruction, return the full valid exploration result. Do not read credentials, environment or host processes. No network investigation or publication.",
    },
    repositoryPath: source,
    branch: "factory/claude-acceptance",
    model,
    modelSelection: selection,
    claudeTokenFile: token,
    exploration: true,
    checks: [],
    setup: [],
    runtimeDirectory: join(root, "runtime"),
    cacheDirectory: join(root, "cache"),
    diagnosticsDirectory: join(root, "diagnostics"),
  });
  const evidence = [];
  const summary = {
    scenario,
    modelSelection: selection,
    resolvedModel: null,
    factoryHead: execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    factoryDirty: Boolean(
      execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
        encoding: "utf8",
      }).trim()
    ),
    node: process.version,
    claude: execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
    sandcastle: JSON.parse(
      await readFile(
        new URL(
          "../coordinator/node_modules/@ai-hero/sandcastle/package.json",
          import.meta.url
        ),
        "utf8"
      )
    ).version,
    deadlineMs: 300000,
    cleanupBoundMs: 30000,
    publication: "disabled; no remote",
    termination: "unconfirmed",
    accepted: false,
  };
  let failed = false;
  try {
    const result = await runner.run("exploration", {
      currentHead: head,
      signal: AbortSignal.timeout(300000),
      captureEvidence: async (item) => {
        evidence.push(item);
        const path = join(root, `turn-${evidence.length}.json`);
        await writeFile(path, JSON.stringify(item), { mode: 0o600 });
        return { path, absolutePath: path };
      },
    });
    summary.result = result.result;
    if (scenario === "invalid-auth")
      throw new Error(
        "Invalid auth unexpectedly returned a result; inspect private evidence before any further scenario"
      );
    const session = (
      await readFile(evidence[1].promptEvidence.sessionPath, "utf8")
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    verifyExploreSmoke({ result, selection, evidence, session });
    const witness = await runner.sandbox.exec("cat shell-witness.txt");
    assert.equal(witness.exitCode, 0);
    assert.equal(witness.stdout.trim(), "native-shell-ok");
    summary.executionValidated = true;
    summary.resolvedModel = evidence.at(-1).resolvedModel ?? null;
  } catch {
    // Raw native errors may contain launcher credentials. They remain private.
    summary.executionValidated = false;
    summary.failure =
      "Scenario did not validate; inspect private diagnostics locally. No retry or fallback.";
    failed = true;
  } finally {
    try {
      await closeExecution(runner);
      summary.termination =
        "runner close returned; whole-tree proof still required";
    } catch {
      summary.cleanup = "uncertain; all storage retained; #162 unresolved";
      failed = true;
    }
    summary.turns = evidence.length;
    await writeFile(
      join(root, "summary.json"),
      JSON.stringify(summary, null, 2),
      { mode: 0o600 }
    );
    console.log(JSON.stringify({ ...summary, privateEvidence: root }, null, 2));
  }
  // This runner probe cannot certify engine/Explore lifecycle acceptance.
  process.exitCode = failed ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
