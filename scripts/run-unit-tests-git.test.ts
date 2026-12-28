// The git environment the runner gives the tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { directGitEnv } from "./run-unit-tests.mjs";

// A stand-in for the Command Line Tools tree: usr/bin/git plus the two
// directories git locates relative to its own real binary.
function fakeGitTree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const usr = join(realpathSync(root), "tools", "usr");
  mkdirSync(join(usr, "bin"), { recursive: true });
  mkdirSync(join(usr, "libexec", "git-core"), { recursive: true });
  mkdirSync(join(usr, "share", "git-core", "templates"), { recursive: true });
  writeFileSync(join(usr, "bin", "git"), "#!/bin/sh\n", { mode: 0o755 });
  return { root, usr };
}

test("on darwin the runner puts the real git first on PATH with its exec and template dirs", (t) => {
  const { root, usr } = fakeGitTree(t);
  const env = directGitEnv(root, {
    platform: "darwin",
    path: "/usr/bin:/bin",
    resolveGit: () => join(usr, "bin", "git"),
  });
  assert.ok(env.PATH);
  const [shimDir, ...rest] = env.PATH.split(delimiter);
  assert.ok(shimDir);
  assert.equal(rest.join(delimiter), "/usr/bin:/bin");
  assert.equal(realpathSync(join(shimDir, "git")), join(usr, "bin", "git"));
  assert.equal(env.GIT_EXEC_PATH, join(usr, "libexec", "git-core"));
  assert.equal(
    env.GIT_TEMPLATE_DIR,
    join(usr, "share", "git-core", "templates"),
  );
  // Git finds these two beside the directory it is started from.
  for (const dir of ["libexec", "share"]) {
    assert.equal(
      realpathSync(join(dirname(shimDir), dir, "git-core")),
      join(usr, dir, "git-core"),
    );
  }
});

// A Seatbelt sandbox takes PATH from the runner but not GIT_EXEC_PATH, so a git
// started there finds its own files from where it was started. Apple git that
// cannot falls back to /Applications/Xcode.app, which the sandbox cannot read.
test(
  "the git the runner puts on PATH finds its own files without the runner's variables",
  { skip: process.platform !== "darwin" && "needs the Command Line Tools git" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = directGitEnv(root, { path: "/usr/bin:/bin" });
    // The system gitconfig is found the same way, from the prefix git derives
    // from where it was started. `--html-path` reports a path from that prefix
    // without needing any file to exist, so it holds on a host with no Xcode
    // too. Under /Applications is the failure this guards against.
    const html = spawnSync("git", ["--html-path"], {
      env: { PATH: env.PATH },
      encoding: "utf8",
    });
    assert.equal(html.status, 0, html.stderr);
    const prefix = join(root, "git-usr") + sep;
    assert.ok(
      html.stdout.trim().startsWith(prefix),
      `git derived its prefix as ${html.stdout.trim()}, not inside ${prefix}`,
    );
    assert.ok(!html.stdout.includes("/Applications/"), html.stdout);
    const result = spawnSync("git", ["--exec-path"], {
      env: { PATH: env.PATH },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(env.GIT_EXEC_PATH);
    assert.equal(
      realpathSync(result.stdout.trim()),
      realpathSync(env.GIT_EXEC_PATH),
    );
  },
);

test("off darwin the runner leaves the environment alone and does not resolve git", () => {
  const env = directGitEnv("/unused", {
    platform: "linux",
    path: "/usr/bin",
    resolveGit: () => assert.fail("resolved git off darwin"),
  });
  assert.deepEqual(env, {});
});

test("on darwin a git whose exec or template dir is missing fails the run, with nothing half-set", (t) => {
  const { root, usr } = fakeGitTree(t);
  rmSync(join(usr, "libexec"), { recursive: true });
  assert.throws(
    () =>
      directGitEnv(root, {
        platform: "darwin",
        path: "/usr/bin",
        resolveGit: () => join(usr, "bin", "git"),
      }),
    /GIT_EXEC_PATH.*does not exist/,
  );
});

test("on darwin a git that cannot be resolved fails the run", (t) => {
  const { root } = fakeGitTree(t);
  assert.throws(
    () =>
      directGitEnv(root, {
        platform: "darwin",
        path: "/usr/bin",
        resolveGit: () => {
          throw new Error(
            "xcrun did not resolve Git inside Command Line Tools",
          );
        },
      }),
    /xcrun did not resolve/,
  );
});
