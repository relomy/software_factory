// Real Sandcastle and Seatbelt, no model, no credentials: the model sandbox reads an issue image from the run's inputs
// folder and cannot write there. Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without
// Command Line Tools Git.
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

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

test(
  "the model sandbox reads an input image and cannot write to the inputs folder",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-issue-images-seatbelt-")),
    );
    let runner: SandcastlePhaseRunner | undefined;
    try {
      const source = join(root, "app");
      const codexHome = join(root, "codex-home");
      const inputs = join(root, "state", "inputs", "task");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      git(source, "pack-refs", "--all");
      const head = git(source, "rev-parse", "main");
      await mkdir(codexHome, { mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
      await mkdir(inputs, { recursive: true });
      const image = join(inputs, "image-1.png");
      await writeFile(image, PNG, { mode: 0o444 });
      runner = new SandcastlePhaseRunner({
        task: {
          id: "task",
          request: "x",
          input: {
            head,
            images: {
              directory: inputs,
              images: [{ path: image, alt: "m", place: "line 1" }],
              failures: [],
            },
          },
        },
        repositoryPath: source,
        branch: "factory/issue-images",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.open(undefined, head);
      const read = await runner.sandbox!.exec(`wc -c < '${image}'`);
      assert.equal(read.exitCode, 0, read.stderr);
      assert.equal(Number(read.stdout.trim()), PNG.length);
      for (const command of [
        `echo x > '${join(inputs, "new.png")}'`,
        `echo x >> '${image}'`,
        `rm -f '${image}'`,
        `mv '${image}' '${join(inputs, "moved.png")}'`,
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each attempt is checked on its own.
        const attempt = await runner.sandbox!.exec(command);
        assert.notEqual(attempt.exitCode, 0, command);
      }
      assert.deepEqual(await readFile(image), PNG);
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
