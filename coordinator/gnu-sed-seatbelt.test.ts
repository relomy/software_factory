// GNU `sed` in the real model profile (docs/coordinator/sandbox-boundaries.md#gnu-sed). Skipped where Seatbelt is
// unusable or `gnu-sed` is not installed.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GNU_SED_DIRECTORY } from "./gnu-sed.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import {
  openRunner,
  skipReason,
  writeCodexHome,
} from "./runner-seatbelt-fixture.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test(
  "in the real model profile `sed -i 's/a/b/' f` edits in place and leaves no backup",
  {
    skip:
      skipReason() ||
      (existsSync(GNU_SED_DIRECTORY) ? false : "gnu-sed is not installed"),
    timeout: 120_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-gnu-sed-test-")),
    );
    let runner: SandcastlePhaseRunner | undefined;
    try {
      const source = join(root, "app");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "ignore");
      const head = git(source, "rev-parse", "main");
      await writeCodexHome(join(root, "codex-home"));
      runner = openRunner(root, "gnu-sed", head);
      await runner.run("checks", phaseContext(head, {}));
      const { sandbox } = runner;
      assert.ok(sandbox);
      assert.equal(
        (await sandbox.exec("command -v sed")).stdout.trim(),
        join(GNU_SED_DIRECTORY, "sed"),
      );
      const result = await sandbox.exec(
        "mkdir gnu-sed-probe && cd gnu-sed-probe && printf 'a\\n' > f && sed -i 's/a/b/' f && cat f && ls",
      );
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, "b\nf\n");
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
