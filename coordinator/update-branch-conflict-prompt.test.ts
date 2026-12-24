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

const commands = [...prompt.matchAll(/```sh\n([\s\S]*?)```/gu)]
  .flatMap((match) => match[1]!.split("\n"))
  .map((line) => line.trim())
  .filter((line) => line.startsWith("git "));
const perFile = commands.filter((command) => command.includes("<file>"));
const renames = commands.filter((command) => command.includes("--name-status"));

/** The worktree the model starts in: a snapshot `conflictSnapshot` makes of a merge of the base into the pull request,
 * after `arrange` has put each side's commits in place. */
function modelWorktree(
  root: string,
  arrange: (context: ReturnType<typeof scenario>) => void,
  conflictedFile: string,
) {
  const context = scenario(root);
  arrange(context);
  context.clone();
  const head = git(context.origin, "rev-parse", `refs/heads/${PR_BRANCH}`);
  const baseTip = git(context.origin, "rev-parse", "refs/heads/main");
  const worktree = join(root, "merge");
  git(context.checkout, "worktree", "add", "--detach", worktree, head);
  const conflicted = startMerge(hostGit, worktree, baseTip);
  assert.deepEqual(conflicted, [conflictedFile]);
  const snapshot = conflictSnapshot(hostGit, context.checkout, worktree, {
    head,
    baseTip,
    conflicted,
    scratch: join(root, "snap"),
  });
  const model = join(root, "model");
  git(context.checkout, "worktree", "add", "--detach", model, snapshot);
  return model;
}

const run = (cwd: string, command: string, file = "a.txt") =>
  execFileSync("sh", ["-c", command.replace("<file>", file)], {
    cwd,
    encoding: "utf8",
  });

test("the prompt's per-file commands show each side's change in a conflict snapshot", () => {
  assert.equal(perFile.length, 2);
  assert.match(prompt, /no `MERGE_HEAD`/u);

  const root = mkdtempSync(join(tmpdir(), "conflict-prompt-"));
  try {
    // Both sides touch a.txt at line 3 (the conflict); each also changes a line the other leaves alone.
    const model = modelWorktree(
      root,
      (context) => {
        context.onPullRequest({
          "a.txt": seedWith(3, "pull request line").replace(
            "line 9",
            "pull request nine",
          ),
        });
        context.onBase({
          "a.txt": seedWith(3, "base line").replace("line 11", "base eleven"),
        });
      },
      "a.txt",
    );

    const [baseSide, pullRequestSide] = perFile.map((command) =>
      run(model, command),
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

test("the prompt's rename commands find the old path where the other side's change is", () => {
  assert.equal(renames.length, 2);

  const root = mkdtempSync(join(tmpdir(), "conflict-prompt-"));
  try {
    // The base renames a.txt to c.txt and changes line 3; the pull request changes line 3 and line 9 of a.txt. The
    // conflict is in c.txt, and the pull request's change to it is recorded under the old name.
    const model = modelWorktree(
      root,
      (context) => {
        context.onPullRequest({
          "a.txt": seedWith(3, "pull request line").replace(
            "line 9",
            "pull request nine",
          ),
        });
        git(context.seed, "switch", "-q", "main");
        git(context.seed, "mv", "a.txt", "c.txt");
        context.onBase({ "c.txt": seedWith(3, "base line") });
      },
      "c.txt",
    );

    const [baseRenames, pullRequestRenames] = renames.map((command) =>
      run(model, command),
    );
    assert.match(baseRenames!, /^R\d+\ta\.txt\tc\.txt$/mu);
    assert.equal(pullRequestRenames, "");
    // The per-file command for the old path shows what the pull request changed.
    const pullRequestSide = run(model, perFile[1]!, "a.txt");
    assert.match(pullRequestSide, /^\+pull request nine$/mu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the prompt asks for the whole construct around each resolution to be re-read", () => {
  assert.match(prompt, /whole function or section/u);
  assert.match(prompt, /above and below the markers/u);
});

test("the prompt does not rely on a single merge base", () => {
  assert.ok(commands.includes("git merge-base --all HEAD^1 HEAD^2"));
  assert.match(prompt, /multiple merge bases/u);
});
