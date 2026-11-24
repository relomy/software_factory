/* oxlint-disable import/no-unassigned-import, standards/no-untracked-test-input -- Initialize the shared Git test environment before loading fixtures. This file tests the sandbox-hooks feature: it reads the `.husky/_` its fixtures generate in temporary trees, never the checkout's. */
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeSandboxHooks,
  provisionSandboxHooks,
} from "./sandbox-hooks.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const run = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }
  ).trim();
const git = (cwd, ...args) => run(cwd, ...args);

// A source repository (`.gitignore` as given, plus tracked `files`) and a task worktree on a branch of it.
async function fixture({ ignore = "", files = {}, hooksPath } = {}) {
  const root = await mkdtemp(join(tmpdir(), "factory-sandbox-hooks-"));
  const source = join(root, "source");
  createScratchRepo(source);
  await writeFile(join(source, ".gitignore"), ignore);
  for (const [path, contents] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(join(source, path), contents, { mode: 0o755 });
  }
  run(source, "add", ".");
  run(source, "commit", "--quiet", "-m", "seed");
  if (hooksPath) run(source, "config", "core.hooksPath", hooksPath);
  const worktree = join(root, "worktree");
  run(source, "worktree", "add", "--quiet", "-b", "task", worktree);
  return {
    root,
    source,
    worktree,
    provision: () =>
      provisionSandboxHooks({
        sourcePath: source,
        worktreePath: worktree,
        git,
      }),
  };
}

async function generatedHooks(source, directory, files) {
  for (const [name, contents] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, directory), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(join(source, directory, name), contents, { mode: 0o755 });
  }
}

const shims = {
  h: '#!/usr/bin/env sh\ns="$(dirname "$(dirname "$0")")/$(basename "$0")"\nexec sh -e "$s" "$@"\n',
  "pre-commit": '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n',
  ".gitignore": "*\n",
};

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
      shims["pre-commit"]
    );
    assert.ok(
      (await stat(join(f.worktree, ".husky/_/h"))).mode & 0o100,
      "the copied shim stays executable"
    );
    assert.equal(git(f.worktree, "status", "--porcelain"), "");
    assert.deepEqual(
      await readFile(join(f.source, ".git", "config")),
      configBefore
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
      "#!/bin/sh\nexit 0\n"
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
      "worktree copy\n"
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
      "sample\n"
    );
    assert.deepEqual(await f.provision(), { outcome: "none" });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a hooks path whose generated directory was never created in the source (husky never ran on the host)", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.equal(outcome.directory, ".husky/_");
    assert.match(outcome.reason, /does not exist in the source checkout/);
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
    assert.match(outcome.reason, /not git-ignored/);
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
    assert.match(outcome.reason, /absolute path of the source checkout/);
    assert.match(outcome.reason, /pre-commit/);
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
    assert.match(outcome.reason, /is empty/);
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
    run(f.source, "config", "core.hooksPath", outside);
    const outcome = await f.provision();
    assert.equal(outcome.outcome, "unavailable");
    assert.match(outcome.reason, /outside the source checkout/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unavailable: a failure while preparing the hooks is recorded rather than thrown", async () => {
  const f = await fixture({ ignore: ".husky/_\n", hooksPath: ".husky/_" });
  try {
    const outcome = await provisionSandboxHooks({
      sourcePath: f.source,
      worktreePath: f.worktree,
      git: () => {
        throw new Error("git exploded");
      },
    });
    assert.equal(outcome.outcome, "unavailable");
    assert.match(outcome.reason, /git exploded/);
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
    "Git hooks: copied the generated .husky/_ (3 files) from the source checkout into the sandbox worktree, so commits there run the repository's hooks"
  );
  assert.match(
    describeSandboxHooks({
      outcome: "present",
      directory: ".githooks",
      location: "worktree",
    }),
    /already in the sandbox worktree/
  );
  assert.match(
    describeSandboxHooks({
      outcome: "present",
      directory: ".git/hooks",
      location: "git-directory",
    }),
    /native hooks.*shared git directory/
  );
  assert.match(
    describeSandboxHooks({ outcome: "none" }),
    /no hooks configured/
  );
  assert.match(
    describeSandboxHooks({ outcome: "not-run" }),
    /not checked.*sandbox never opened/
  );
  assert.equal(
    describeSandboxHooks({
      outcome: "unavailable",
      directory: ".husky/_",
      reason: "it does not exist in the source checkout",
    }),
    "Git hooks UNAVAILABLE in the sandbox: .husky/_ is configured but it does not exist in the source checkout, so model commits there ran without the repository's hooks (the hook gate still re-runs them on the host)"
  );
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
    assert.match(outcome.reason, /symlink/);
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
    assert.match(outcome.reason, /symlink/);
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
    assert.match(outcome.reason, /symlink.*alias|alias.*symlink/);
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
    assert.match(outcome.reason, /symlink/);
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
    assert.match(outcome.reason, /symlink/);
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
        assert.match(outcome.reason, /EACCES|permission/i);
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
  }
);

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
