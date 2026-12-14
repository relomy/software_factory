/* oxlint-disable import/no-unassigned-import, standards/no-untracked-test-input -- Initialize the shared Git test environment before loading fixtures. This file tests the sandbox-hooks feature: it reads the `.husky/_` its fixtures generate in temporary trees, never the checkout's. */
// Hooks the sandbox worktree gets (copied, present, none) and the one-line description of each outcome. The
// unavailable outcomes are in sandbox-hooks-unavailable.test.ts.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { fixture, generatedHooks, shims } from "./sandbox-hooks-fixture.ts";
import { text } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("copied: a generated, ignored hooks directory missing from the worktree is copied from the source, with modes, and no config is written", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    const configBefore = await readFile(join(f.source, ".git", "config"));
    const outcome = await f.provision();
    assert.deepEqual(outcome, {
      outcome: "copied",
      directory: ".husky/_",
      files: 3,
    });
    assert.equal(
      await readFile(join(f.worktree, ".husky/_/pre-commit"), "utf8"),
      shims["pre-commit"],
    );
    assert.ok(
      (await stat(join(f.worktree, ".husky/_/h"))).mode & 0o100,
      "the copied shim stays executable",
    );
    assert.equal(git(f.worktree, "status", "--porcelain"), "");
    assert.deepEqual(
      await readFile(join(f.source, ".git", "config")),
      configBefore,
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("copied: husky's own nested .gitignore is enough, with no ignore rule in the repository", async () => {
  const f = await fixture({ hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    assert.equal((await f.provision()).outcome, "copied");
    assert.equal(git(f.worktree, "status", "--porcelain"), "");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("present: a tracked hooks directory is already in the worktree and is left as it is", async () => {
  const f = await fixture({
    files: { ".githooks/pre-commit": "#!/bin/sh\nexit 0\n" },
    hooksPath: ".githooks",
  });
  try {
    await writeFile(join(f.source, ".githooks/pre-commit"), "edited\n");
    const outcome = await f.provision();
    assert.deepEqual(outcome, {
      outcome: "present",
      directory: ".githooks",
      location: "worktree",
    });
    assert.equal(
      await readFile(join(f.worktree, ".githooks/pre-commit"), "utf8"),
      "#!/bin/sh\nexit 0\n",
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("present: a hooks directory already in the worktree is never overwritten, even when the source has other files", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    await generatedHooks(f.worktree, ".husky/_", { h: "worktree copy\n" });
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "present");
    assert.equal(
      await readFile(join(f.worktree, ".husky/_/h"), "utf8"),
      "worktree copy\n",
    );
    await assert.rejects(stat(join(f.worktree, ".husky/_/pre-commit")), {
      code: "ENOENT",
    });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("present: a native hook in the repository's git directory already runs in the sandbox", async () => {
  const f = await fixture();
  try {
    const hooks = join(f.source, ".git", "hooks");
    await writeFile(join(hooks, "pre-commit.sample"), "sample\n");
    await writeFile(join(hooks, "commit-msg"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    assert.deepEqual(await f.provision(), {
      outcome: "present",
      directory: ".git/hooks",
      location: "git-directory",
    });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("none: no hooks path and only git's sample hooks means no hooks are configured", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.source, ".git", "hooks", "pre-commit.sample"),
      "sample\n",
    );
    assert.deepEqual(await f.provision(), { outcome: "none" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("each outcome is described in one line, and only unavailable asks for attention", () => {
  assert.equal(
    describeSandboxHooks({
      outcome: "copied",
      directory: ".husky/_",
      files: 3,
    }),
    "Git hooks: copied the generated .husky/_ (3 files) from the source checkout into the sandbox worktree, so commits there run the repository's hooks",
  );
  assert.match(
    text(
      describeSandboxHooks({
        outcome: "present",
        directory: ".githooks",
        location: "worktree",
      }),
      "description",
    ),
    /already in the sandbox worktree/,
  );
  assert.match(
    text(
      describeSandboxHooks({
        outcome: "present",
        directory: ".git/hooks",
        location: "git-directory",
      }),
      "description",
    ),
    /native hooks.*shared git directory/,
  );
  assert.match(
    text(describeSandboxHooks({ outcome: "none" }), "description"),
    /no hooks configured/,
  );
  assert.match(
    text(describeSandboxHooks({ outcome: "not-run" }), "description"),
    /not checked.*sandbox never opened/,
  );
  assert.equal(
    describeSandboxHooks({
      outcome: "unavailable",
      directory: ".husky/_",
      reason: "it does not exist in the source checkout",
    }),
    "Git hooks UNAVAILABLE in the sandbox: .husky/_ is configured but it does not exist in the source checkout, so model commits there ran without the repository's hooks (the hook gate still re-runs them on the host)",
  );
});

test("a hook that uses ~ or $HOME is not a baked host path and is still copied", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", {
      ...shims,
      h: '#!/usr/bin/env sh\n[ -f ~/.huskyrc ] && . ~/.huskyrc\n[ -f "$HOME/.config/husky/init.sh" ] && . "$HOME/.config/husky/init.sh"\n',
    });
    assert.equal((await f.provision()).outcome, "copied");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
