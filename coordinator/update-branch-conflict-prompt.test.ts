// The conflict prompt's commands for reading each side run against a snapshot `conflictSnapshot` really makes, so the
// prompt and the snapshot cannot drift apart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { hostGit } from "./host-git.ts";
import { PR_BRANCH, scenario, seedWith } from "./update-branch-fixture.ts";
import { conflictSnapshot, startMerge } from "./update-branch/merge-git.ts";

const prompt = readFileSync(
  new URL("./prompts/conflict.md", import.meta.url),
  "utf8",
);

test("the prompt's per-file commands show each side's change in a conflict snapshot", () => {
  const commands = [...prompt.matchAll(/```sh\n([\s\S]*?)```/gu)]
    .flatMap((match) => match[1]!.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line.startsWith("git "));
  assert.equal(commands.length, 2);
  assert.match(prompt, /no `MERGE_HEAD`/u);

  const root = mkdtempSync(join(tmpdir(), "conflict-prompt-"));
  try {
    const context = scenario(root);
    // Both sides touch a.txt at line 3 (the conflict); each also changes a line the other leaves alone.
    context.onPullRequest({
      "a.txt": seedWith(3, "pull request line").replace(
        "line 9",
        "pull request nine",
      ),
    });
    context.onBase({
      "a.txt": seedWith(3, "base line").replace("line 11", "base eleven"),
    });
    context.clone();
    const head = git(context.origin, "rev-parse", `refs/heads/${PR_BRANCH}`);
    const baseTip = git(context.origin, "rev-parse", "refs/heads/main");
    const worktree = join(root, "merge");
    git(context.checkout, "worktree", "add", "--detach", worktree, head);
    const conflicted = startMerge(hostGit, worktree, baseTip);
    assert.deepEqual(conflicted, ["a.txt"]);
    const snapshot = conflictSnapshot(hostGit, context.checkout, worktree, {
      head,
      baseTip,
      conflicted,
      scratch: join(root, "snap"),
    });
    const model = join(root, "model");
    git(context.checkout, "worktree", "add", "--detach", model, snapshot);

    const [baseSide, pullRequestSide] = commands.map((command) =>
      execFileSync("sh", ["-c", command.replace("<file>", "a.txt")], {
        cwd: model,
        encoding: "utf8",
      }),
    );
    assert.match(baseSide!, /^\+base line$/mu);
    assert.match(baseSide!, /^\+base eleven$/mu);
    assert.doesNotMatch(baseSide!, /pull request/u);
    assert.match(pullRequestSide!, /^\+pull request line$/mu);
    assert.match(pullRequestSide!, /^\+pull request nine$/mu);
    assert.doesNotMatch(pullRequestSide!, /base/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the prompt asks for the whole construct around each resolution to be re-read", () => {
  assert.match(prompt, /whole function or section/u);
  assert.match(prompt, /above and below the markers/u);
});
