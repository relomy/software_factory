// The host-side allowlist entries.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  allBrowserValidationTargets,
  browserValidationTarget,
} from "./browser-targets.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test("the dk_dashboard entry names the UI paths of its screenshot rule", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-browser-targets-"));
  try {
    const repositoryPath = createScratchRepo(join(root, "source"));
    git(
      repositoryPath,
      "remote",
      "add",
      "origin",
      "https://github.com/relomy/dk_dashboard.git",
    );

    assert.deepEqual(browserValidationTarget({ repositoryPath })?.uiPaths, [
      "src/components/",
      "src/routes/",
      "src/App.css",
      "src/tailwind.css",
      "src/lib/live*",
      "src/lib/playerCardView.ts",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a uiPaths entry has a `*` only as its last character", () => {
  for (const target of allBrowserValidationTargets) {
    for (const entry of target.uiPaths) {
      const star = entry.indexOf("*");
      assert.ok(
        star === -1 || star === entry.length - 1,
        `${target.repository}: "${entry}" has a "*" that is not trailing, so it would match literally`,
      );
    }
  }
});
