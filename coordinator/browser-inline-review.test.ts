// Browser validation of the review within an implementation run, through the CLI's `run --issue` entry point.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withDashboard, type ReviewTurn } from "./browser-run-fixtures.ts";
import type { FileSandbox } from "./browser-run-sandbox-fakes.ts";

const PREFIX = "org.chromium.Chromium.MachPortRendezvousServer.";
const GRANT = { register: [`${PREFIX}*`], lookup: [`${PREFIX}*`] };
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("pixels"),
]);
const CITATION =
  "header-after-click.png: fixture Dashboard mock fixtures (VITE_USE_MOCK=true); flow: open /, click the header link; viewport 1024x768";

const screenshotDirectory = (guidance: string) =>
  /`([^`]*\/screenshots)`/u.exec(guidance)![1]!;

test("the review within an implementation run drives the browser at the implementation head, and its comment cites the retained screenshot", () =>
  withDashboard(async (dashboard) => {
    let reviewed: ReviewTurn | undefined;
    const run = await dashboard.implement({
      review: async (turn) => {
        reviewed = turn;
        await writeFile(
          join(screenshotDirectory(turn.guidance), "header-after-click.png"),
          PNG,
        );
        return { result: "reviewed", summary: `Spec: ${CITATION}` };
      },
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    const [review] = run.sandboxes.filter((s) => s.ran.includes("review"));
    assert.deepEqual(review!.options.machServices, GRANT);
    assert.equal(
      review!.options.env.PLAYWRIGHT_BROWSERS_PATH,
      join(dashboard.tools, "browsers"),
    );
    // The worktree, and the setup in the review sandbox, are at the corrected implementation head.
    const published = run.state.publication.commit;
    assert.equal(reviewed!.head, published);
    assert.equal(review!.setUpAt, published);
    assert.notEqual(published, run.state.startingCommit);
    assert.ok(
      reviewed!.guidance.includes(
        join(dashboard.tools, "node_modules/playwright/index.mjs"),
      ),
    );
    assert.match(
      reviewed!.guidance,
      /fresh server from this worktree.*VITE_USE_MOCK=true.*--host 127\.0\.0\.1/su,
    );
    // The reviewer is told the harness places its screenshots, and given the evidence ladder.
    assert.match(
      reviewed!.guidance,
      /reach the pull request body through the harness/u,
    );
    assert.match(reviewed!.guidance, /stated-gap/u);
    assert.match(
      reviewed!.guidance,
      /only to make a screenshot look good.*finding/su,
    );

    const [evidence] = await run.browserEvidence();
    assert.equal(evidence!.status, "ready");
    assert.equal(evidence!.repository, "relomy/dk_dashboard");
    const screenshot = evidence!.screenshots![0]!;
    assert.equal(screenshot.name, "header-after-click.png");
    assert.match(
      screenshot.path,
      /^evidence\/github-relomy-dk-dashboard-issue-5\/screenshots\/review-attempt-001-[0-9a-f-]+\/header-after-click\.png$/u,
    );
    const retained = join(dashboard.stateDirectory, screenshot.path);
    assert.deepEqual(await readFile(retained), PNG);
    assert.equal((await stat(retained)).mode & 0o777, 0o600);
    assert.ok(run.comments.at(-1)!.includes(CITATION), run.comments.at(-1));
    // The same file reaches the pull request's screenshot branch, and the comment embeds it.
    assert.deepEqual(
      run.screenshots.map(({ pullNumber, files }) => [pullNumber, files]),
      [[7, [{ name: "header-after-click.png", bytes: PNG }]]],
    );
    assert.ok(
      run.comments
        .at(-1)!
        .includes(
          "![header-after-click.png](https://example.invalid/pr-7/header-after-click.png)",
        ),
      run.comments.at(-1),
    );
  }));

const grantOf = ({ options }: FileSandbox, tools: string) => ({
  machServices: options.machServices,
  browsersPath: options.env.PLAYWRIGHT_BROWSERS_PATH,
  toolsMounted: options.mounts.some((mount) => mount.hostPath === tools),
});
const NO_GRANT = {
  machServices: undefined,
  browsersPath: undefined,
  toolsMounted: false,
};

test("only the review sandbox of an implementation run has the grant: implementation, correction before and after the review, and every checks sandbox have none", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({ reviewerBreaksChecks: true });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.state.correctionCycles, 2);
    const review = run.sandboxes.filter((s) => s.ran.includes("review"));
    assert.equal(review.length, 1);
    assert.deepEqual(review[0]!.ran, ["review"]);
    const others = run.sandboxes.filter((s) => s !== review[0]);
    // The model sandbox, which also takes the correction after the review, and a checks sandbox for each of: the
    // implementation head, its baseline, the corrected head, the reviewer's head and the head corrected after it.
    assert.deepEqual(
      others.map((sandbox) => sandbox.ran.join()),
      [
        "implementation,correction,correction",
        "checks",
        "checks",
        "checks",
        "checks",
        "checks",
      ],
    );
    for (const sandbox of others)
      assert.deepEqual(grantOf(sandbox, dashboard.tools), NO_GRANT);
    for (const prompt of run.sandboxes
      .filter((sandbox) => sandbox !== review[0])
      .flatMap((sandbox) => sandbox.prompts))
      assert.doesNotMatch(JSON.stringify(prompt), /playwright|chromium/iu);
  }));

test("the implement prompt of an allowlisted repository says the phase has no browser and what to write where screenshots are asked for", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement();

    assert.equal(run.state.status, "human-review", run.state.error);
    const [model] = run.sandboxes;
    assert.equal(model!.ran[0], "implementation");
    const prompt = Object.values(model!.prompts[0] as object).join("\n");
    assert.match(prompt, /The implementation phase has no browser/u);
    assert.match(
      prompt,
      /When the change touches UI and the repository's own rules ask for screenshots.*`Screenshots: pending review \(implementation has no browser\)`/su,
    );
    assert.match(
      prompt,
      /When the change touches no UI, state in `prEvidence` that no UI changed/u,
    );
    assert.match(prompt, /add or adjust the fixture data/u);
    assert.match(
      prompt,
      /isolated render of the component on a dev harness route/u,
    );
  }));

test("an implementation run of a repository off the allowlist grants nothing and never mentions a browser", () =>
  withDashboard(
    async (dashboard) => {
      const run = await dashboard.implement();

      assert.equal(run.state.status, "human-review", run.state.error);
      // The review shares the model sandbox with the other model phases.
      assert.equal(
        run.sandboxes[0]!.ran.join(),
        "implementation,correction,review",
      );
      for (const sandbox of run.sandboxes) {
        assert.deepEqual(grantOf(sandbox, dashboard.tools), NO_GRANT);
        assert.doesNotMatch(
          JSON.stringify(sandbox.prompts),
          /playwright|chromium|browser validation/iu,
        );
        assert.doesNotMatch(
          JSON.stringify(sandbox.prompts),
          /no browser|pending review/iu,
        );
      }
      assert.deepEqual(await run.browserEvidence(), []);
    },
    { repository: "relomy/dk_results" },
  ));
