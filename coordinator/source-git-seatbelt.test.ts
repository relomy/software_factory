// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without Command Line Tools Git.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

function skipReason() {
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

interface OpenRunner {
  runner: SandcastlePhaseRunner;
  source: string;
  gitDir: string;
  head: string;
}

function sandboxOf({ sandbox }: SandcastlePhaseRunner) {
  assert.ok(sandbox);
  return sandbox;
}

async function withOpenRunner(body: (open: OpenRunner) => Promise<void>) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-source-git-seatbelt-")),
  );
  let runner: SandcastlePhaseRunner | undefined;
  try {
    const source = join(root, "app");
    const codexHome = join(root, "codex-home");
    createScratchRepo(source);
    await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "fixture");
    // A packed-refs file must exist for it to be mountable read-only.
    git(source, "pack-refs", "--all");
    const head = git(source, "rev-parse", "main");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    runner = new SandcastlePhaseRunner({
      task: { id: "source-git", request: "x", input: { head } },
      repositoryPath: source,
      branch: "factory/source-git",
      model: "none",
      codexHome,
      checks: ["true"],
      diagnosticsDirectory: join(root, "diagnostics"),
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
    });
    await runner.open(undefined, head);
    await body({ runner, source, gitDir: join(source, ".git"), head });
  } finally {
    if (runner) await runner.close();
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "the model sandbox keeps normal git work in its worktree",
  { skip: skipReason() },
  async () =>
    withOpenRunner(async ({ runner }) => {
      const result = await sandboxOf(runner).exec(
        "echo hello > note.txt && git add note.txt && git -c user.name=T -c user.email=t@example.com commit -q -m work && git status --porcelain && git log --oneline",
      );
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /work/);
      assert.match(result.stdout, /fixture/);
    }),
);

test(
  "the model sandbox cannot write the source HEAD, packed-refs or description",
  { skip: skipReason() },
  async () =>
    withOpenRunner(async ({ runner, gitDir }) => {
      const before: Record<string, string> = {};
      for (const name of ["HEAD", "packed-refs", "description"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        before[name] = await readFile(join(gitDir, name), "utf8");
        for (const command of [
          `echo '# probe' >> '${join(gitDir, name)}'`,
          `rm -f '${join(gitDir, name)}'`,
          `mv '${join(gitDir, name)}' '${join(gitDir, `${name}.moved`)}'`,
        ]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          const result = await sandboxOf(runner).exec(command);
          assert.notEqual(result.exitCode, 0, command);
          assert.match(result.stderr, /Operation not permitted/, command);
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        assert.equal(await readFile(join(gitDir, name), "utf8"), before[name]);
      }
      // git itself is denied the same way, and the source stays readable for the host afterwards.
      const symref = await sandboxOf(runner).exec(
        `git -C '${gitDir}/..' symbolic-ref HEAD refs/heads/factory/source-git`,
      );
      assert.notEqual(symref.exitCode, 0);
      assert.equal(git(gitDir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    }),
);

test(
  "a forced ref move from the model sandbox is detected by the guard",
  { skip: skipReason() },
  async () =>
    withOpenRunner(async ({ runner, source, head }) => {
      const guard = await runner.sourceGitGuard();
      // Prevention does not cover refs/heads (the task branch lives there), so the move succeeds and detection reports it.
      await assert.rejects(
        guard.around(() =>
          sandboxOf(runner).exec(
            `git -c user.name=T -c user.email=t@example.com commit -q --allow-empty -m rogue && git update-ref refs/heads/main HEAD`,
          ),
        ),
        (error: unknown) => {
          if (!isRecord(error)) return false;
          const changes = error.sourceGitChanges;
          if (!Array.isArray(changes)) return false;
          const [first]: unknown[] = changes;
          return (
            changes.length === 1 &&
            typeof first === "string" &&
            first.startsWith(`refs/heads/main: ${head} -> `)
          );
        },
      );
      assert.notEqual(git(source, "rev-parse", "main"), head);
      // The task branch alone moving is the normal case.
      await guard.around(() =>
        sandboxOf(runner).exec(
          `git -c user.name=T -c user.email=t@example.com commit -q --allow-empty -m ok`,
        ),
      );
    }),
);
