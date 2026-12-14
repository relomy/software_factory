/* oxlint-disable import/no-unassigned-import, standards/no-untracked-test-input -- Initialize the shared Git test environment before loading fixtures. This file tests the sandbox-hooks feature: it reads the `.husky/_` its fixtures generate in temporary trees, never the checkout's. */
// Hooks the sandbox cannot get: each reason the outcome is unavailable, symlinks refused, and a failed copy that
// leaves nothing behind.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { provisionSandboxHooks } from "./sandbox-hooks.mjs";
import {
  fixture,
  generatedHooks,
  type HooksOutcome,
  shims,
} from "./sandbox-hooks-fixture.ts";
import { text } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("unavailable: a hooks path whose generated directory was never created in the source (husky never ran on the host)", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.equal(outcome.directory, ".husky/_");
    assert.match(
      text(outcome.reason, "reason"),
      /does not exist in the source checkout/,
    );
    await assert.rejects(stat(join(f.worktree, ".husky")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a source hooks directory that is not git-ignored is not copied, so setup's clean-worktree check still holds", async () => {
  const f = await fixture({ hooksPath: "hooks-out" });
  try {
    await generatedHooks(f.source, "hooks-out", shims);
    // Nothing ignores the generated files, so a copy would show up as untracked.
    await writeFile(join(f.source, "hooks-out/.gitignore"), "");
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /not git-ignored/);
    await assert.rejects(stat(join(f.worktree, "hooks-out")), {
      code: "ENOENT",
    });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: hooks that name the source checkout's absolute path would fail in the sandbox, so they are not copied", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", {
      ...shims,
      "pre-commit": `#!/bin/sh\nexec sh ${join(f.source, ".husky/_/h")} "$@"\n`,
    });
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(
      text(outcome.reason, "reason"),
      /absolute path of the source checkout/,
    );
    assert.match(text(outcome.reason, "reason"), /pre-commit/);
    await assert.rejects(stat(join(f.worktree, ".husky")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: an empty generated directory has no hooks to provide", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await mkdir(join(f.source, ".husky/_"), { recursive: true });
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /is empty/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a hooks directory outside the source checkout is not copied", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "shared-hooks");
    await mkdir(outside);
    await writeFile(join(outside, "pre-commit"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    git(f.source, "config", "core.hooksPath", outside);
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /outside the source checkout/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a failure while preparing the hooks is recorded rather than thrown", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    const outcome: HooksOutcome = await provisionSandboxHooks({
      sourcePath: f.source,
      worktreePath: f.worktree,
      git: () => {
        throw new Error("git exploded");
      },
    });
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /git exploded/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a destination component that is a symlink out of the worktree is refused, and nothing is written through it", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    const elsewhere = join(f.root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, join(f.worktree, ".husky"));
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.equal(outcome.directory, ".husky/_");
    assert.match(text(outcome.reason, "reason"), /symlink/);
    assert.deepEqual(await readdir(elsewhere), []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a dangling symlink at the destination is refused rather than written through", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    await mkdir(join(f.worktree, ".husky"));
    const target = join(f.root, "not-yet");
    await symlink(target, join(f.worktree, ".husky/_"));
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /symlink/);
    await assert.rejects(stat(target), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a symlink inside the source hooks directory is refused, not copied as an absolute link", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    await symlink("h", join(f.source, ".husky/_/alias"));
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.equal(outcome.directory, ".husky/_");
    assert.match(
      text(outcome.reason, "reason"),
      /symlink.*alias|alias.*symlink/,
    );
    await assert.rejects(stat(join(f.worktree, ".husky")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a symlinked directory inside the source hooks directory is refused too", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.source, ".husky/_", shims);
    await mkdir(join(f.root, "real"));
    await writeFile(join(f.root, "real/x"), "x\n");
    await symlink(join(f.root, "real"), join(f.source, ".husky/_/sub"));
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /symlink/);
    await assert.rejects(stat(join(f.worktree, ".husky")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a source hooks directory that is itself a symlink is refused", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    await generatedHooks(f.root, "real-hooks", shims);
    await mkdir(join(f.source, ".husky"));
    await symlink(join(f.root, "real-hooks"), join(f.source, ".husky/_"));
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(text(outcome.reason, "reason"), /symlink/);
    await assert.rejects(stat(join(f.worktree, ".husky")), { code: "ENOENT" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test(
  "unavailable: a copy that fails midway leaves no partial directory in the worktree",
  { skip: process.getuid?.() === 0 && "root can read any file" },
  async () => {
    const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
    try {
      await generatedHooks(f.source, ".husky/_", shims);
      // Listed and ignored like the rest, but cp cannot read it, so the copy stops after creating the directory.
      const unreadable = join(f.source, ".husky/_/zz-unreadable");
      await writeFile(unreadable, "x\n");
      await chmod(unreadable, 0o000);
      try {
        const outcome = await f.provision();
        assert.equal(outcome.outcome, "unavailable");
        assert.match(text(outcome.reason, "reason"), /EACCES|permission/i);
        await assert.rejects(stat(join(f.worktree, ".husky/_")), {
          code: "ENOENT",
        });
        assert.equal(git(f.worktree, "status", "--porcelain"), "");
      } finally {
        await chmod(unreadable, 0o644);
      }
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);
