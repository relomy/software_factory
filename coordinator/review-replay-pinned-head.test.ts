// `review --replay --head <sha>` at a commit that `refs/pull/<n>/head` does not reach (docs/coordinator/review-replay.md
// "Pinned heads").
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CreatePullRequestReader } from "./review-admission.ts";
import { pullRequestReader } from "./review-replay-reader.ts";
import { runCli, withReviewRequest } from "./review-request-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type Reader = Awaited<ReturnType<CreatePullRequestReader>>;

test("a replay pinned to a commit no ref reaches (one a force-push dropped) fetches it by sha", () =>
  withReviewRequest({ pr: { state: "merged" } }, async (fixture) => {
    // `refs/pull/<n>/head` carries only the final head: the dropped commit is on no ref of the remote.
    git(fixture.remote, "update-ref", "refs/pull/7/head", fixture.prHead);
    const tree = git(fixture.remote, "rev-parse", `${fixture.prHead}^{tree}`);
    const dropped = git(
      fixture.remote,
      "commit-tree",
      tree,
      "-p",
      fixture.prHead,
      "-m",
      "dropped by a force-push",
    );
    assert.equal(git(fixture.remote, "branch", "--contains", dropped), "");
    assert.throws(() =>
      git(fixture.repository, "cat-file", "-e", `${dropped}^{commit}`),
    );
    const { tracker: source } = await fixture.deps.createWriters();
    assert.ok("getPullRequest" in source);
    const pr = await (source as Reader).getPullRequest({ number: 7 });
    const reader = pullRequestReader({ getPullRequest: async () => pr });
    const out = await runCli(
      fixture.args(
        "--state-dir",
        await mkdtemp(join(tmpdir(), "replay-state-")),
        "--replay",
        "--head",
        dropped,
      ),
      { ...fixture.deps, createPullRequestReader: async () => reader },
    );
    assert.equal(out.thrown, undefined);
    const printed = JSON.parse(out.out[0]!) as {
      runRecord: { startingRevision: string };
    };
    assert.equal(printed.runRecord.startingRevision, dropped);
    git(fixture.repository, "cat-file", "-e", `${dropped}^{commit}`);
  }));
