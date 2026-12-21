// Shared by the Seatbelt setup tests: the skip reason where Seatbelt is unusable, a scratch repository's git, and a
// real Sandcastle phase runner over a scratch repository whose setup output is gitignored. Not a test file.
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  enterClaudeHarness,
  leaveClaudeHarness,
  providerOptions,
} from "./sandcastle-runner-fakes.ts";
import type { Provider } from "./sandcastle-runner-fakes.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

/** The runner a test drives, over the scratch repository `source` at its commit `head`. */
interface RunnerFixture {
  runner: SandcastlePhaseRunner;
  source: string;
  head: string;
}

export function skipReason() {
  if (process.platform !== "darwin") return "Seatbelt unavailable";
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" },
    );
  } catch {
    return "Seatbelt unavailable";
  }
  try {
    resolveCommandLineToolsGit();
  } catch {
    return "Command Line Tools Git unavailable (xcrun resolves Git elsewhere, e.g. Xcode)";
  }
  return false;
}

// Setup output must be gitignored, as a real repo's `node_modules` or `.venv` is.
export async function withRunner(
  setup: string[],
  body: (fixture: RunnerFixture) => Promise<void>,
  // Claude, the factory's default, unless a test names Codex.
  { provider = "claude" }: { provider?: Provider } = {},
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-setup-seatbelt-test-")),
  );
  let runner: SandcastlePhaseRunner | undefined;
  // A Claude run refuses the host's ambient `CLAUDE_CODE_TMPDIR`, so it is removed while the runner is open.
  if (provider === "claude") enterClaudeHarness();
  try {
    const source = join(root, "app");
    const diagnosticsDirectory = join(root, "diagnostics");
    const codexHome = join(root, "codex-home");
    createScratchRepo(source);
    await writeFile(
      join(source, ".gitignore"),
      ".sandcastle/\norder.log\nsetup.marker\n",
    );
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "fixture");
    const head = git(source, "rev-parse", "main");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const claudeTokenFile = join(root, "claude-token");
    await writeFile(claudeTokenFile, "not-a-real-token", { mode: 0o600 });
    runner = new SandcastlePhaseRunner({
      task: { id: "setup-seatbelt", request: "x", input: { head } },
      repositoryPath: source,
      branch: "factory/setup-seatbelt",
      ...providerOptions(provider, { codexHome, claudeTokenFile }),
      checks: ["true"],
      setup,
      runId: "test-run-id",
      diagnosticsDirectory,
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
    });
    await body({ runner, source, head });
  } finally {
    try {
      if (runner) await runner.close();
    } finally {
      if (provider === "claude") leaveClaudeHarness();
      await rm(root, { recursive: true, force: true });
    }
  }
}
