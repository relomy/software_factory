// `update-branch`'s conflict phase through the real runner (fake sandbox, real scratch git repositories): what the
// model edits in its own worktree reaches the merge, and everything that can go wrong ends with nothing pushed.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { closeExecution } from "./execution-cleanup.ts";
import { hostGit } from "./host-git.ts";
import { runUpdateBranch } from "./update-branch.ts";
import { conflictResolver } from "./update-branch-conflict.ts";
import { PR_BRANCH, scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;
type Edit = (worktree: string) => void;

const block = (result: unknown) =>
  `<factory-result>${JSON.stringify(result)}</factory-result>`;
const resolved = block({ result: "resolved", summary: "kept both" });
const bothLines = seedWith(3, "pull request line and base line");

// A pull request and a base that change line 3 differently, and a second file that is not in the conflict.
function conflicting(context: Context) {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "a.txt": seedWith(3, "base line") });
  context.clone();
}

// Runs the command with the real conflict phase: the model turn is `edit` on the model's worktree, then `stdout`.
async function runWithModel(
  context: Context,
  {
    edit,
    stdout = resolved,
    commit = false,
    fail,
  }: {
    edit?: Edit;
    stdout?: string;
    commit?: boolean;
    fail?: Error;
  },
) {
  const worktrees: string[] = [];
  const prompts: Record<string, string>[] = [];
  const harness = await agentPhaseHarness(async (turn) => {
    prompts.push(turn.promptArgs);
    if (fail) throw fail;
    edit?.(worktrees[0]!);
    if (commit) harness.sandbox.head = "9".repeat(40);
    return {
      stdout,
      commits: commit ? [{ sha: "9".repeat(40) }] : [],
      iterations: [{}],
    };
  });
  const resolveConflict = conflictResolver({
    git: hostGit,
    createRunner: async (task) => {
      const dir = join(context.state, `model-${task.id}`);
      git(
        context.checkout,
        "worktree",
        "add",
        "--detach",
        dir,
        task.input.head,
      );
      worktrees.push(dir);
      harness.sandbox.head = task.input.head;
      return {
        run: (phase, runContext) =>
          harness.runner.run(phase, {
            ...harness.context,
            ...runContext,
          }),
        sandbox: { worktreePath: dir },
        close: async () => {
          git(context.checkout, "worktree", "remove", "--force", dir);
        },
      };
    },
  });
  try {
    const result = await runUpdateBranch(
      {
        pullRequest: 7,
        repositoryPath: context.checkout,
        stateDirectory: context.state,
      },
      context.dependencies({ resolveConflict }),
    );
    return { result, prompts, worktrees };
  } finally {
    await harness.cleanup();
  }
}

function scratch(body: (context: Context) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "update-branch-conflict-"));
    try {
      await body(scenario(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test(
  "a two-sided conflict is resolved by the phase: its edits become a merge commit of exactly the head and the base tip",
  scratch(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    const baseTip = git(context.origin, "rev-parse", "refs/heads/main");
    const { result, prompts } = await runWithModel(context, {
      edit: (worktree) => {
        // The model starts from the markers.
        assert.match(
          readFileSync(join(worktree, "a.txt"), "utf8"),
          /^<<<<<<< /mu,
        );
        writeFileSync(join(worktree, "a.txt"), bothLines);
      },
    });
    assert.equal(result.outcome, "updated");
    const pushed = context.remoteHead();
    assert.equal(
      git(context.origin, "rev-list", "--parents", "-n", "1", pushed),
      `${pushed} ${head} ${baseTip}`,
    );
    assert.equal(
      git(context.origin, "show", `${pushed}:a.txt`),
      bothLines.trimEnd(),
    );
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.pullRequestTitle, "Change line 3");
    assert.match(prompts[0]?.conflictedFiles ?? "", /a\.txt/u);
    assert.equal(
      git(context.checkout, "worktree", "list").split("\n").length,
      1,
    );
  }),
);

test(
  "an unsure model's needs-human answer pushes nothing and puts its file and question in the comment",
  scratch(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    const { result } = await runWithModel(context, {
      stdout: block({
        result: "needs-human",
        file: "a.txt",
        question: "Which timeout wins?",
      }),
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /Which timeout wins\?/u);
    assert.match(context.comments.join("\n"), /a\.txt/u);
  }),
);

const FAILURES: {
  name: string;
  options: Parameters<typeof runWithModel>[1];
  cause: RegExp;
}[] = [
  {
    name: "a result still invalid after the runner's one resume",
    options: { stdout: block({ result: "needs-human", file: "a.txt" }) },
    cause: /stopped on an error/u,
  },
  {
    name: "a sandbox error",
    options: { fail: new Error("sandbox exploded") },
    cause: /Claude invocation failed|sandbox exploded/u,
  },
  {
    name: "a deadline",
    options: {
      fail: new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    },
    cause: /stopped on an error/u,
  },
  {
    name: "an abort",
    options: {
      fail: new DOMException("This operation was aborted", "AbortError"),
    },
    cause: /stopped on an error/u,
  },
];

for (const { name, options, cause } of FAILURES)
  test(
    `${name} ends needs-human with nothing pushed, the pull request flagged and the cause in the comment`,
    scratch(async (context) => {
      conflicting(context);
      const head = context.remoteHead();
      const { result } = await runWithModel(context, options);
      assert.equal(result.outcome, "needs-human");
      assert.equal(context.remoteHead(), head);
      assert.deepEqual(context.labels, ["agent:needs-attention"]);
      assert.match(context.comments.join("\n"), cause);
    }),
  );

const GUARDS: {
  name: string;
  options: Parameters<typeof runWithModel>[1];
  problem: RegExp;
}[] = [
  {
    name: "a conflict marker left in the file",
    options: { edit: () => undefined },
    problem: /conflict marker remains in a\.txt/u,
  },
  {
    name: "a file outside the conflict",
    options: {
      edit: (worktree) => {
        writeFileSync(join(worktree, "a.txt"), bothLines);
        writeFileSync(join(worktree, "b.txt"), "changed by the model\n");
      },
    },
    problem: /outside the merge: b\.txt/u,
  },
  {
    name: "a commit made by the model, which moves HEAD",
    options: {
      edit: (worktree) => writeFileSync(join(worktree, "a.txt"), bothLines),
      commit: true,
    },
    problem: /must not create commits/u,
  },
  {
    name: "a conflicted file the model deleted",
    options: {
      edit: (worktree) => rmSync(join(worktree, "a.txt")),
    },
    problem: /deleted the conflicted file a\.txt/u,
  },
];

for (const { name, options, problem } of GUARDS)
  test(
    `the guards stop ${name}, through the real phase result`,
    scratch(async (context) => {
      conflicting(context);
      const head = context.remoteHead();
      const { result } = await runWithModel(context, options);
      assert.equal(result.outcome, "needs-human");
      assert.equal(context.remoteHead(), head);
      assert.deepEqual(context.labels, ["agent:needs-attention"]);
      assert.match(context.comments.join("\n"), problem);
      assert.equal(
        git(context.checkout, "worktree", "list").split("\n").length,
        1,
      );
      assert.equal(PR_BRANCH, "factory/task-1");
    }),
  );

test(
  "a tracked symlink the model replaces with a file is refused, and nothing outside the repository is written",
  scratch(async (context) => {
    // The link points outside the repository; copying the model's file over it would write through the link.
    const outside = join(context.state, "outside.txt");
    writeFileSync(outside, "untouched\n");
    git(context.seed, "switch", "-q", PR_BRANCH);
    symlinkSync(outside, join(context.seed, "link"));
    git(context.seed, "add", "--", "link");
    git(context.seed, "commit", "-q", "-m", "pr adds a link");
    git(context.seed, "push", "-q", "origin", PR_BRANCH);
    conflicting(context);
    const head = context.remoteHead();
    const { result } = await runWithModel(context, {
      edit: (worktree) => {
        writeFileSync(join(worktree, "a.txt"), bothLines);
        unlinkSync(join(worktree, "link"));
        writeFileSync(join(worktree, "link"), "written by the model\n");
      },
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(readFileSync(outside, "utf8"), "untouched\n");
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /`?link`?/u);
  }),
);

test(
  "a path under a tracked dangling symlink is refused with the containment message, and nothing outside the repository is created",
  scratch(async (context) => {
    // The link's target directory does not exist, so the link dangles: `existsSync` reports it missing and the
    // containment check would climb past it to the repository root, where the path looks inside.
    const missing = join(context.state, "missing-outside");
    git(context.seed, "switch", "-q", PR_BRANCH);
    symlinkSync(missing, join(context.seed, "dlink"));
    git(context.seed, "add", "--", "dlink");
    git(context.seed, "commit", "-q", "-m", "pr adds a dangling link");
    git(context.seed, "push", "-q", "origin", PR_BRANCH);
    conflicting(context);
    const head = context.remoteHead();
    const { result } = await runWithModel(context, {
      edit: (worktree) => {
        writeFileSync(join(worktree, "a.txt"), bothLines);
        unlinkSync(join(worktree, "dlink"));
        mkdirSync(join(worktree, "dlink"));
        writeFileSync(
          join(worktree, "dlink", "new.txt"),
          "written by the model\n",
        );
      },
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(existsSync(missing), false);
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(
      context.comments.join("\n"),
      /the model changed a path outside the repository: dlink\/new\.txt/u,
    );
  }),
);

test("the conflict phase is stopped when the run is stopped, and by its own deadline", async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const resolveConflict = conflictResolver({
    git: hostGit,
    deadlineMinutes: 5,
    createRunner: () =>
      Promise.resolve({
        run: (_phase: string, context: { signal?: AbortSignal }) => {
          seen.push(context.signal);
          return Promise.reject(new Error("stopped"));
        },
      }),
  });
  const run = new AbortController();
  await assert.rejects(
    resolveConflict({
      runId: "update-branch-7-ab",
      snapshot: "1".repeat(40),
      baseTip: "2".repeat(40),
      signal: run.signal,
      files: [],
      close: closeExecution,
    } as never),
    /stopped/u,
  );
  assert.equal(seen[0]!.aborted, false);
  run.abort(new Error("Received SIGTERM"));
  assert.equal(seen[0]!.aborted, true, "the run's signal reaches the phase");
});

test("the conflict phase's runner is swept after it closes, also when the phase fails", async () => {
  const order: string[] = [];
  const resolveConflict = conflictResolver({
    git: hostGit,
    createRunner: () =>
      Promise.resolve({
        run: () => Promise.reject(new Error("phase failed")),
        close: () => void order.push("close"),
        sweepLeftovers: () => {
          order.push("sweep");
          return Promise.resolve();
        },
      }),
  });
  await assert.rejects(
    resolveConflict({
      runId: "update-branch-7-ab",
      snapshot: "1".repeat(40),
      baseTip: "2".repeat(40),
      files: [],
      close: closeExecution,
    } as never),
    /phase failed/u,
  );
  assert.deepEqual(order, ["close", "sweep"]);
});
