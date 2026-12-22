// The conflicts `update-branch` sends to the owner without the model, and what the model phase is handed.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { runUpdateBranch, type ConflictRequest } from "./update-branch.ts";
import { PR_BRANCH, scenario, seedWith } from "./update-branch-fixture.ts";

function withScenario(
  body: (context: ReturnType<typeof scenario>) => Promise<void>,
) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "update-branch-"));
    try {
      await body(scenario(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const run = (
  context: ReturnType<typeof scenario>,
  dependencies: ReturnType<ReturnType<typeof scenario>["dependencies"]>,
) =>
  runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    dependencies,
  );

function conflicting(context: ReturnType<typeof scenario>) {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "a.txt": seedWith(3, "base line") });
  context.clone();
}

const resolvedBothWays = (request: ConflictRequest) => {
  writeFileSync(
    join(request.worktree, "a.txt"),
    seedWith(3, "pull request line and base line"),
  );
  return Promise.resolve({ result: "resolved" as const });
};

test(
  "a binary conflict ends needs-human before any model call, names the file and its kind, and pushes nothing",
  withScenario(async (context) => {
    context.onPullRequest({ "image.bin": "pr\0bytes\n" });
    const head = context.remoteHead();
    context.onBase({ "image.bin": "base\0bytes\n" });
    context.clone();
    let model = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          model += 1;
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.equal(model, 0);
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /`image\.bin`.*binary/u);
  }),
);

test(
  "a file deleted on one side and changed on the other ends needs-human before any model call and names the kind",
  withScenario(async (context) => {
    git(context.seed, "switch", "-q", PR_BRANCH);
    git(context.seed, "rm", "-q", "b.txt");
    git(context.seed, "commit", "-q", "-m", "pr deletes b");
    git(context.seed, "push", "-q", "origin", PR_BRANCH);
    const head = context.remoteHead();
    context.onBase({ "b.txt": "b changed on the base\n" });
    context.clone();
    let model = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          model += 1;
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.equal(model, 0);
    assert.equal(context.remoteHead(), head);
    assert.match(
      context.comments.join("\n"),
      /`b\.txt`.*deleted on the pull request and changed on the base/u,
    );
  }),
);

test(
  "a pull request that mixes a binary conflict with a text conflict goes to the owner without the model, naming only what needs a choice",
  withScenario(async (context) => {
    context.onPullRequest({
      "a.txt": seedWith(3, "pull request line"),
      "image.bin": "pr\0bytes\n",
    });
    context.onBase({
      "a.txt": seedWith(3, "base line"),
      "image.bin": "base\0bytes\n",
    });
    context.clone();
    let model = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          model += 1;
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.equal(model, 0);
    const comment = context.comments.join("\n");
    assert.match(comment, /`image\.bin`.*binary/u);
    assert.doesNotMatch(comment, /`a\.txt`.*binary/u);
  }),
);

test(
  "a file git merges as binary through an attribute leaves no conflict markers and goes to the owner without the model",
  withScenario(async (context) => {
    context.onPullRequest({
      "f.dat": "pull request text\n",
      ".gitattributes": "*.dat -merge\n",
    });
    const head = context.remoteHead();
    context.onBase({ "f.dat": "base text\n" });
    context.clone();
    let model = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          model += 1;
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.equal(model, 0);
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /`f\.dat`.*no conflict markers/u);
  }),
);

test(
  "a link that both sides add differently has no text to combine and goes to the owner without the model",
  withScenario(async (context) => {
    git(context.seed, "switch", "-q", PR_BRANCH);
    symlinkSync("pull-request-target", join(context.seed, "link"));
    git(context.seed, "add", "--", "link");
    git(context.seed, "commit", "-q", "-m", "pr adds a link");
    git(context.seed, "push", "-q", "origin", PR_BRANCH);
    const head = context.remoteHead();
    git(context.seed, "switch", "-q", "main");
    symlinkSync("base-target", join(context.seed, "link"));
    git(context.seed, "add", "--", "link");
    git(context.seed, "commit", "-q", "-m", "base adds a link");
    git(context.seed, "push", "-q", "origin", "main");
    context.clone();
    let model = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          model += 1;
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.equal(model, 0);
    assert.equal(context.remoteHead(), head);
    assert.match(context.comments.join("\n"), /`link`/u);
  }),
);

test(
  "the model phase is given the run id and a snapshot commit that holds the conflict markers with the head and the base tip as parents",
  withScenario(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    const baseTip = git(context.origin, "rev-parse", "refs/heads/main");
    const requests: ConflictRequest[] = [];
    await run(
      context,
      context.dependencies({
        resolveConflict: async (request) => {
          requests.push(request);
          return resolvedBothWays(request);
        },
      }),
    );
    const [request] = requests;
    assert.match(request?.runId ?? "", /^update-branch-7-/u);
    const snapshot = request?.snapshot ?? "";
    assert.equal(
      git(context.checkout, "rev-list", "--parents", "-n", "1", snapshot),
      `${snapshot} ${head} ${baseTip}`,
    );
    assert.match(
      git(context.checkout, "show", `${snapshot}:a.txt`),
      /^<<<<<<< /mu,
    );
    assert.equal(git(context.checkout, "show", `${snapshot}:b.txt`), "b");
  }),
);

test(
  "the model choice is saved with the run",
  withScenario(async (context) => {
    conflicting(context);
    const modelSelection = { provider: "claude", model: "claude-sonnet-5-5" };
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: resolvedBothWays,
        modelSelection,
        modelSelectionSource: "default for update-branch",
      }),
    );
    const saved = JSON.parse(
      readFileSync(join(context.state, `${result.record.runId}.json`), "utf8"),
    ) as { executionConfig?: unknown };
    assert.deepEqual(saved.executionConfig, {
      modelSelection,
      modelSelectionSource: "default for update-branch",
    });
  }),
);
