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
import { gitChildEnv } from "./git-env.ts";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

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
      { stdio: "ignore" }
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

export const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8", env: gitChildEnv() }
  ).trim();

// Setup output must be gitignored, as a real repo's `node_modules` or `.venv` is.
export async function withRunner(
  setup: string[],
  body: (fixture: RunnerFixture) => Promise<void>
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-setup-seatbelt-test-"))
  );
  let runner: SandcastlePhaseRunner | undefined;
  try {
    const source = join(root, "app");
    const diagnosticsDirectory = join(root, "diagnostics");
    const codexHome = join(root, "codex-home");
    createScratchRepo(source);
    await writeFile(
      join(source, ".gitignore"),
      ".sandcastle/\norder.log\nsetup.marker\n"
    );
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "fixture");
    const head = git(source, "rev-parse", "main");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    runner = new SandcastlePhaseRunner({
      task: { id: "setup-seatbelt", request: "x", input: { head } },
      repositoryPath: source,
      branch: "factory/setup-seatbelt",
      model: "none",
      codexHome,
      checks: ["true"],
      setup,
      runId: "test-run-id",
      diagnosticsDirectory,
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
    });
    await body({ runner, source, head });
  } finally {
    if (runner) await runner.close();
    await rm(root, { recursive: true, force: true });
  }
}
