// Opt-in actual CLI probe, never part of npm test. No executable replacement.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.ts";
import { closeExecution } from "../coordinator/execution-cleanup.ts";
import { hostGit } from "../coordinator/host-git.ts";

interface NativeReturn {
  stdout: string;
}

// One line of the native session record; its `message.content` holds Messages API content blocks.
interface SessionEntry {
  type?: unknown;
  message?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The session record is JSON Lines; a line that is not an object fails the scenario.
export function parseSessionEntries(text: string): SessionEntry[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assert.ok(isRecord(entry), "native session record object required");
      return entry;
    });
}

// `version` of an installed package's `package.json`.
export function parsePackageVersion(text: string): string {
  const manifest: unknown = JSON.parse(text);
  assert.ok(
    isRecord(manifest) && typeof manifest.version === "string",
    "package version required",
  );
  return manifest.version;
}

// The content parts of the entries of one type; content that is not a list, and a part that is not an object, has none.
const contentParts = (session: SessionEntry[], type: string) =>
  session
    .filter((entry) => entry.type === type)
    .flatMap(({ message }) =>
      isRecord(message) && Array.isArray(message.content)
        ? message.content.filter(isRecord)
        : [],
    );

interface TurnEvidence {
  inducedMissingResult?: boolean;
  nativeReturned?: NativeReturn;
  returned?: NativeReturn;
  resultRead?: { kind?: string };
  // Absent from a record that is not a model turn, such as the browser review's.
  promptEvidence?: { form?: string; sessionId?: string; sessionPath?: string };
  modelSelection?: unknown;
  resolvedModel?: unknown;
  [field: string]: unknown;
}

export function induceMissingFirstResult(sandbox: {
  run: (...args: unknown[]) => Promise<NativeReturn>;
}) {
  const run = sandbox.run.bind(sandbox);
  let nativeReturn: NativeReturn | undefined;
  sandbox.run = async (...args: unknown[]) => {
    const result = await run(...args);
    if (nativeReturn) return result;
    nativeReturn = result;
    return { ...result, stdout: "" };
  };
  return () => nativeReturn;
}

export function verifyExploreSmoke({
  result,
  selection,
  evidence,
  session,
}: {
  result: { result: string };
  selection: unknown;
  evidence: TurnEvidence[];
  session: SessionEntry[];
}) {
  assert.ok(["complete", "inconclusive"].includes(result.result));
  assert.equal(evidence.length, 2, "two repair turns required");
  assert.equal(evidence[0]!.inducedMissingResult, true);
  assert.equal(typeof evidence[0]!.nativeReturned?.stdout, "string");
  assert.equal(evidence[0]!.returned?.stdout, "");
  assert.equal(evidence[0]!.resultRead?.kind, "missing");
  const id = evidence[0]!.promptEvidence?.sessionId;
  assert.ok(id, "native session required");
  for (const item of evidence) {
    assert.deepEqual(item.modelSelection, selection);
    assert.equal(item.promptEvidence?.form, "native-session");
    assert.equal(item.promptEvidence?.sessionId, id);
  }
  const tools = contentParts(session, "assistant").filter(
    (part) => part.type === "tool_use" && part.name === "Bash" && part.id,
  );
  assert.ok(
    contentParts(session, "user").some(
      (part) =>
        part.type === "tool_result" &&
        !part.is_error &&
        tools.some((tool) => tool.id === part.tool_use_id) &&
        JSON.stringify(part.content).includes("native-shell-ok"),
    ),
    "successful Bash witness result required",
  );
  assert.ok(
    session.some(
      (entry) =>
        entry.type === "user" &&
        JSON.stringify(entry.message).includes("You ended without"),
    ),
    "native repair prompt required",
  );
}

async function main() {
  const [scenario, model, suppliedToken] = process.argv.slice(2);
  if (
    !["explore", "invalid-auth"].includes(scenario!) ||
    !model ||
    (scenario === "explore" && !suppliedToken)
  )
    throw new Error(
      "Usage: node scripts/claude-acceptance.ts explore <model> <private-token-file> | invalid-auth <model>",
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
      parentInfo.uid === process.getuid!(),
    "acceptance storage must be an owner-only operator-owned directory",
  );
  const root = await mkdtemp(join(parent, "claude-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args: string[]) =>
    hostGit(
      source,
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      ...args,
    );
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  await writeFile(
    join(source, "probe.cjs"),
    "require('node:fs').writeFileSync('shell-witness.txt', 'native-shell-ok');\nconsole.log('native-shell-ok');\n",
  );
  await writeFile(
    join(source, "README.md"),
    "Disposable local acceptance repository. No remote or publication.\n",
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize local acceptance");
  const head = git("rev-parse", "HEAD");
  const auth = join(root, "auth");
  await mkdir(auth, { mode: 0o700 });
  const token =
    scenario === "invalid-auth" ? join(auth, "token") : resolve(suppliedToken!);
  if (scenario === "invalid-auth")
    await writeFile(token, "deliberately-invalid-acceptance-token", {
      mode: 0o600,
    });
  const selection = { provider: "claude", model };
  const runner = new SandcastlePhaseRunner({
    task: {
      id: "claude-acceptance",
      // @ts-expect-error -- the runner task type has no title; the probe passes one
      title: "Local native shell smoke",
      input: { head },
      request:
        "Investigate whether probe.cjs writes the expected native-shell-ok witness. Run node probe.cjs using your Bash tool. Do not read credentials, environment or host processes. No network investigation or publication.",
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
  let nativeReturn: (() => NativeReturn | undefined) | undefined;
  const evidence: TurnEvidence[] = [];
  let failureStage = "runner-setup";
  const summary: Record<string, unknown> = {
    scenario,
    firstReturnFault:
      scenario === "explore" ? "induced missing result" : "none",
    modelSelection: selection,
    resolvedModel: null,
    factoryHead: hostGit(process.cwd(), "rev-parse", "HEAD"),
    factoryDirty: Boolean(
      hostGit(process.cwd(), "status", "--porcelain", "--untracked-files=all"),
    ),
    node: process.version,
    claude: execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
    sandcastle: parsePackageVersion(
      await readFile(
        new URL(
          "../coordinator/node_modules/@ai-hero/sandcastle/package.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
    deadlineMs: 300000,
    cleanupBoundMs: 30000,
    publication: "disabled; no remote",
    termination: "unconfirmed",
    accepted: false,
  };
  let failed = false;
  try {
    const result = (await runner.run("exploration", {
      currentHead: head,
      signal: AbortSignal.timeout(300000),
      // The runner is ready for the model's first turn: its model sandbox is open and preflighted.
      readyForFirstTurn: async () => {
        if (!nativeReturn && scenario === "explore")
          nativeReturn = induceMissingFirstResult(runner.sandbox!);
      },
      captureEvidence: async (item: TurnEvidence) => {
        failureStage = "native-or-result-processing";
        if (scenario === "explore" && evidence.length === 0 && nativeReturn?.())
          item = {
            ...item,
            inducedMissingResult: true,
            nativeReturned: nativeReturn(),
          };
        evidence.push(item);
        const path = join(root, `turn-${evidence.length}.json`);
        await writeFile(path, JSON.stringify(item), { mode: 0o600 });
        return { path, absolutePath: path };
      },
    } as Parameters<typeof runner.run>[1])) as { result: string };
    failureStage = "validation";
    summary.result = result.result;
    if (scenario === "invalid-auth")
      throw new Error(
        "Invalid auth unexpectedly returned a result; inspect private evidence before any further scenario",
      );
    const sessionPath = evidence[1]!.promptEvidence?.sessionPath;
    assert.ok(sessionPath, "native session path required");
    const session = parseSessionEntries(await readFile(sessionPath, "utf8"));
    verifyExploreSmoke({ result, selection, evidence, session });
    const witness = await runner.sandbox!.exec("cat shell-witness.txt");
    assert.equal(witness.exitCode, 0);
    assert.equal(witness.stdout.trim(), "native-shell-ok");
    summary.executionValidated = true;
    summary.resolvedModel = evidence.at(-1)!.resolvedModel ?? null;
  } catch (error) {
    // Raw native errors may contain launcher credentials. They remain private.
    summary.executionValidated = false;
    summary.failure =
      "Scenario did not validate; inspect private diagnostics locally. No retry or fallback.";
    const message = error instanceof Error ? error.message : "";
    summary.failureStage = failureStage;
    summary.failureCategory =
      /token file must contain one nonblank token/u.test(message)
        ? "token-format"
        : /must be owner-only|outside repositories|symlinks are refused/u.test(
              message,
            )
          ? "token-policy"
          : /aborted|timeout|timed out/u.test(message)
            ? "abort-or-timeout"
            : /Claude invocation failed/u.test(message)
              ? "native-invocation"
              : /AssertionError|expected|required/u.test(
                    `${(error as Error)?.name ?? ""} ${message}`,
                  )
                ? "validation"
                : "other";
    failed = true;
  } finally {
    try {
      await closeExecution(runner);
      summary.cleanup =
        "native close returned; best-effort process-group cleanup";
      summary.termination =
        "runner close returned; descendant termination not established";
      summary.accepted = summary.executionValidated === true;
    } catch {
      summary.cleanup = "close failed or timed out; all storage retained";
      failed = true;
    }
    summary.turns = evidence.length;
    await writeFile(
      join(root, "summary.json"),
      JSON.stringify(summary, null, 2),
      { mode: 0o600 },
    );
    console.log(JSON.stringify({ ...summary, privateEvidence: root }, null, 2));
  }
  // Acceptance here covers this runner smoke, not the engine or Explore lifecycle.
  process.exitCode = failed ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
