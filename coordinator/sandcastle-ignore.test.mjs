// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeSandcastleIgnore,
  ensureSandcastleIgnore,
} from "./sandcastle-ignore.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "factory-sandcastle-ignore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  createScratchRepo(root);
  return root;
}

const ignorePath = (root) => join(root, ".sandcastle", ".gitignore");

test("a repository with no .sandcastle creates the self-ignoring file, and git then sees nothing under .sandcastle/", async (t) => {
  const root = await repository(t);
  const outcome = await ensureSandcastleIgnore({ repositoryPath: root, git });
  assert.deepEqual(outcome, { outcome: "created" });
  assert.equal(
    await readFile(ignorePath(root), "utf8"),
    ".gitignore\n.env\nlogs/\nworktrees/\n"
  );
  // What Sandcastle and the factory leave behind there.
  await mkdir(join(root, ".sandcastle", "worktrees", "w"), { recursive: true });
  await mkdir(join(root, ".sandcastle", "logs"), { recursive: true });
  await writeFile(join(root, ".sandcastle", "worktrees", "w", "f"), "x");
  await writeFile(join(root, ".sandcastle", "logs", "run.log"), "x");
  await writeFile(join(root, ".sandcastle", ".env"), "SECRET=1\n");
  assert.equal(git(root, "status", "--porcelain", "--", ".sandcastle"), "");
  git(root, "add", "-A");
  assert.equal(git(root, "diff", "--cached", "--name-only"), "");
});

test("an existing .sandcastle directory without the file gets one", async (t) => {
  const root = await repository(t);
  await mkdir(join(root, ".sandcastle"));
  await writeFile(join(root, ".sandcastle", "config.json"), "{}\n");
  const outcome = await ensureSandcastleIgnore({ repositoryPath: root, git });
  assert.equal(outcome.outcome, "created");
  assert.ok((await stat(ignorePath(root))).isFile());
});

test("an existing file that ignores worktrees/ is present and byte-for-byte untouched", async (t) => {
  const root = await repository(t);
  await mkdir(join(root, ".sandcastle"));
  const original = "# mine\nworktrees/\n";
  await writeFile(ignorePath(root), original);
  const outcome = await ensureSandcastleIgnore({ repositoryPath: root, git });
  assert.deepEqual(outcome, { outcome: "present" });
  assert.equal(await readFile(ignorePath(root), "utf8"), original);
});

test("an existing file that leaves worktrees/ unignored is present-incomplete, untouched, and warned about on stderr", async (t) => {
  const root = await repository(t);
  const warnings = t.mock.method(console, "error", () => {});
  await mkdir(join(root, ".sandcastle"));
  const original = ".env\nlogs/\n";
  await writeFile(ignorePath(root), original);
  const outcome = await ensureSandcastleIgnore({ repositoryPath: root, git });
  assert.deepEqual(outcome, { outcome: "present-incomplete" });
  assert.equal(await readFile(ignorePath(root), "utf8"), original);
  assert.deepEqual(
    warnings.mock.calls.map((call) => call.arguments.join(" ")),
    [describeSandcastleIgnore(outcome)]
  );
});

test("created and present outcomes print no warning", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  const root = await repository(t);
  await ensureSandcastleIgnore({ repositoryPath: root, git });
  await ensureSandcastleIgnore({ repositoryPath: root, git });
  assert.deepEqual(warnings.mock.calls, []);
});

test("each outcome, and a run that never reached it, has a one-line description", () => {
  for (const outcome of ["created", "present", "present-incomplete", "not-run"])
    assert.match(describeSandcastleIgnore({ outcome }), /^Sandcastle ignore/);
  assert.match(
    describeSandcastleIgnore({ outcome: "present-incomplete" }),
    /\.sandcastle\/worktrees\//
  );
});
