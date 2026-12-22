// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSourceGitGuard } from "./source-git-guard.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

type Guard = Awaited<ReturnType<typeof openSourceGitGuard>>;
// What the guard throws when a phase changed the source repository's git data.
type GuardFailure = Error & { sourceGitChanges: string[]; cause: Error };

// A throwaway source repo on `main` with a second commit available, and the guard watching it for `factory/t`.
async function withGuard(
  body: (fixture: { repo: string; guard: Guard }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "source-guard-")));
  try {
    const repo = createScratchRepo(join(root, "app"));
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "one");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "two");
    git(repo, "branch", "factory/t", "main");
    const guard = await openSourceGitGuard({
      git: (args) => git(repo, ...args),
      taskBranch: "factory/t",
    });
    await body({ repo, guard });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const changesDuring = async (
  guard: Guard,
  change: () => Promise<unknown>,
  options?: { ownsBaseBranch?: boolean },
) => {
  try {
    await guard.around(change, options);
  } catch (error) {
    return (error as GuardFailure).sourceGitChanges;
  }
  return [];
};

test("moving the task branch and leaving everything else alone is not a change", async () => {
  await withGuard(async ({ repo, guard }) => {
    const changes = await changesDuring(guard, async () =>
      git(repo, "update-ref", "refs/heads/factory/t", "main~1"),
    );
    assert.deepEqual(changes, []);
  });
});

test("the review's base branch, which a review that takes a base creates and removes itself, is not a change", async () => {
  await withGuard(async ({ repo, guard }) => {
    git(repo, "branch", "factory/t-before", "main~1");
    const changes = await changesDuring(
      guard,
      async () => {
        git(repo, "branch", "-D", "factory/t-before");
        git(repo, "branch", "factory/t-before", "main");
      },
      { ownsBaseBranch: true },
    );
    assert.deepEqual(changes, []);
  });
});

test("in any other phase a change to the base branch's ref is reported", async () => {
  await withGuard(async ({ repo, guard }) => {
    const changes = await changesDuring(guard, async () =>
      git(repo, "branch", "factory/t-before", "main"),
    );
    assert.equal(changes.length, 1);
    assert.match(changes[0]!, /refs\/heads\/factory\/t-before/u);
  });
});

test("around returns the guarded work's value when nothing else changed", async () => {
  await withGuard(async ({ guard }) => {
    assert.equal(await guard.around(async () => "done"), "done");
  });
});

test("a forced move of another branch is reported with both ids", async () => {
  await withGuard(async ({ repo, guard }) => {
    const old = git(repo, "rev-parse", "main");
    const target = git(repo, "rev-parse", "main~1");
    const changes = await changesDuring(guard, async () =>
      git(repo, "update-ref", "refs/heads/main", target),
    );
    assert.deepEqual(changes, [`refs/heads/main: ${old} -> ${target}`]);
  });
});

test("created and deleted refs are reported, including tags", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    git(repo, "branch", "doomed", "main");
    const changes = await changesDuring(guard, async () => {
      git(repo, "tag", "v1", "main");
      git(repo, "branch", "-D", "doomed");
    });
    assert.deepEqual(changes.sort(), [
      `refs/heads/doomed: deleted (was ${main})`,
      `refs/tags/v1: created at ${main}`,
    ]);
  });
});

test("redirecting HEAD is reported", async () => {
  await withGuard(async ({ repo, guard }) => {
    const changes = await changesDuring(guard, async () =>
      git(repo, "symbolic-ref", "HEAD", "refs/heads/factory/t"),
    );
    assert.deepEqual(changes, [
      'HEAD: "ref: refs/heads/main" -> "ref: refs/heads/factory/t"',
    ]);
  });
});

test("a line added to packed-refs is reported", async () => {
  await withGuard(async ({ repo, guard }) => {
    const path = join(repo, ".git", "packed-refs");
    const changes = await changesDuring(guard, async () =>
      writeFile(path, "# probe\n"),
    );
    assert.deepEqual(changes, [
      "refs: unreadable after the phase (fatal: unexpected line in .git/packed-refs: # probe)",
      "packed-refs: unparseable line: # probe",
    ]);
  });
});

test("a phase that throws after changing the source reports the change, not its own error", async () => {
  await withGuard(async ({ repo, guard }) => {
    await assert.rejects(
      guard.around(async () => {
        git(repo, "tag", "v1", "main");
        throw new Error("model crashed");
      }),
      (error: GuardFailure) =>
        error.sourceGitChanges.length === 1 &&
        /model crashed/.test(error.cause.message) &&
        /source repository's git data/.test(error.message),
    );
  });
});

test("a created branch is named in the message with a hint", async () => {
  await withGuard(async ({ repo, guard }) => {
    await assert.rejects(
      guard.around(async () => git(repo, "branch", "refactor/token-budget-x")),
      (error: GuardFailure) =>
        /\(1 change\); nothing was restored\. Changed: refs\/heads\/refactor\/token-budget-x\./.test(
          error.message,
        ) &&
        error.message.includes(
          "A new branch usually comes from a branch name in the issue text.",
        ),
    );
  });
});

test("many changed refs name at most 3, count the rest and stay short", async () => {
  await withGuard(async ({ repo, guard }) => {
    await assert.rejects(
      guard.around(async () => {
        for (let i = 0; i < 12; i += 1)
          git(repo, "tag", `t${String(i).padStart(2, "0")}`, "main");
      }),
      (error: GuardFailure) =>
        error.sourceGitChanges.length === 12 &&
        error.message.includes(
          "Changed: refs/tags/t00, refs/tags/t01, refs/tags/t02 and 9 more",
        ) &&
        !error.message.includes("refs/tags/t03") &&
        !error.message.includes("A new branch") &&
        error.message.length < 400,
    );
  });
});

test("a long changed ref name is cut to 80 characters", async () => {
  await withGuard(async ({ repo, guard }) => {
    const name = `refs/tags/${"x".repeat(120)}`;
    await assert.rejects(
      guard.around(async () =>
        git(repo, "tag", name.slice("refs/tags/".length), "main"),
      ),
      (error: GuardFailure) =>
        error.message.includes(`Changed: ${name.slice(0, 79)}…`) &&
        !error.message.includes(name.slice(0, 81)),
    );
  });
});

test("a phase that throws without touching the source keeps its own error", async () => {
  await withGuard(async ({ guard }) => {
    await assert.rejects(
      guard.around(async () => {
        throw new Error("model crashed");
      }),
      /^Error: model crashed$/,
    );
  });
});

// What a `git fetch` leaves behind, run as the guarded work, with the informational notes captured.
async function guarded(guard: Guard, work: () => Promise<unknown>) {
  const notes: string[] = [];
  let changes: string[] = [];
  try {
    await guard.around(work, {
      onInformational: (lines) => notes.push(...lines),
    });
  } catch (error) {
    changes = (error as GuardFailure).sourceGitChanges;
  }
  return { changes, notes };
}

test("a fetch-style refs/remotes change passes and is recorded as informational", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    const { changes, notes } = await guarded(guard, async () =>
      git(repo, "update-ref", "refs/remotes/origin/main", main),
    );
    assert.deepEqual(changes, []);
    assert.deepEqual(notes, [`refs/remotes/origin/main: created at ${main}`]);
  });
});

test("a packed-refs rewrite that touches only refs/remotes passes", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    const older = git(repo, "rev-parse", "main~1");
    git(repo, "update-ref", "refs/remotes/origin/main", main);
    git(repo, "pack-refs", "--all");
    const { changes, notes } = await guarded(guard, async () => {
      git(repo, "update-ref", "refs/remotes/origin/main", older);
      git(repo, "update-ref", "refs/remotes/origin/topic", main);
      git(repo, "pack-refs", "--all");
    });
    assert.deepEqual(changes, []);
    assert.deepEqual(notes.sort(), [
      `refs/remotes/origin/main: ${main} -> ${older}`,
      `refs/remotes/origin/topic: created at ${main}`,
    ]);
  });
});

test("a packed-refs rewrite that moves main still fails", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    const older = git(repo, "rev-parse", "main~1");
    git(repo, "pack-refs", "--all");
    const { changes } = await guarded(guard, async () => {
      git(repo, "update-ref", "refs/heads/main", older);
      git(repo, "pack-refs", "--all");
    });
    assert.ok(changes.includes(`refs/heads/main: ${main} -> ${older}`));
    assert.ok(changes.some((line) => line.startsWith("packed-refs: ")));
  });
});

test("a corrupted packed-refs fails even when the refs around it are remotes", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    git(repo, "update-ref", "refs/remotes/origin/main", main);
    git(repo, "pack-refs", "--all");
    const path = join(repo, ".git", "packed-refs");
    const { changes } = await guarded(guard, async () =>
      appendFile(path, "junk line\n"),
    );
    assert.ok(changes.includes("packed-refs: unparseable line: junk line"));
  });
});

test("other namespaces and tags still fail alongside remotes changes", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    const { changes, notes } = await guarded(guard, async () => {
      git(repo, "update-ref", "refs/remotes/origin/main", main);
      git(repo, "update-ref", "refs/notes/x", main);
      git(repo, "tag", "v1", "main");
    });
    assert.deepEqual(changes.sort(), [
      `refs/notes/x: created at ${main}`,
      `refs/tags/v1: created at ${main}`,
    ]);
    assert.deepEqual(notes, [`refs/remotes/origin/main: created at ${main}`]);
  });
});

test("the sandbox env disables automatic gc through git's environment config", async () => {
  await withGuard(async ({ guard }) => {
    assert.deepEqual(guard.sandboxEnv, {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "maintenance.auto",
      GIT_CONFIG_VALUE_1: "false",
    });
  });
});

test("the read-only mounts cover the source git dir's HEAD, packed-refs and description, skipping files that do not exist", async () => {
  await withGuard(async ({ repo, guard }) => {
    const gitDir = join(repo, ".git");
    const mounts = (g: Guard) =>
      g.readOnlyMounts.map(({ hostPath, sandboxPath, readonly }) => {
        assert.equal(hostPath, sandboxPath);
        assert.equal(readonly, true);
        return hostPath;
      });
    // Sandcastle rejects a mount whose host path is missing, so a repository without packed-refs gets two.
    assert.deepEqual(mounts(guard), [
      join(gitDir, "HEAD"),
      join(gitDir, "description"),
    ]);
    git(repo, "pack-refs", "--all");
    const packed = await openSourceGitGuard({
      git: (args) => git(repo, ...args),
      taskBranch: "factory/t",
    });
    assert.deepEqual(mounts(packed), [
      join(gitDir, "HEAD"),
      join(gitDir, "packed-refs"),
      join(gitDir, "description"),
    ]);
  });
});

test("a change set longer than any preview is reported in full, never summarized as 'more lines'", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = git(repo, "rev-parse", "main");
    const { changes } = await guarded(guard, async () => {
      for (let i = 0; i < 12; i += 1) git(repo, "tag", `t${i}`, main);
      git(repo, "pack-refs", "--all");
    });
    const packed = changes.filter((line) => line.startsWith("packed-refs: "));
    // The twelve tags, plus main, which pack-refs moves into packed-refs.
    assert.equal(packed.length, 13);
    assert.ok(packed.includes(`packed-refs: + ${main} refs/tags/t11`));
    assert.ok(!changes.some((line) => /more lines/.test(line)));
  });
});
