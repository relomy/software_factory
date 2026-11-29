// A browser that cannot start, through each coordinator entry point that reviews: the same primary diagnostic and the
// same question result for a criterion the reviewer cannot verify without it.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  CHROMIUM_OUTPUT,
  failedStartup,
  PRIMARY,
} from "./browser-review-fixtures.ts";
import { withDashboard, type RunScript } from "./browser-run-fixtures.ts";
import { unpatchedSkipReason } from "./seatbelt-mach-fixtures.ts";

const QUESTION =
  "Unverified: the header link opens the live view. The browser did not start.";
const ENTRY_POINTS = ["implement", "reviewPullRequest"] as const;

// What one entry point did with a browser that failed to start and a reviewer that then asked a question.
async function startupFailure(entryPoint: (typeof ENTRY_POINTS)[number]) {
  let seen: Record<string, unknown> | undefined;
  await withDashboard(async (dashboard) => {
    let guidance = "";
    const script: RunScript = {
      startup: failedStartup,
      review: async (turn) => {
        guidance = turn.guidance;
        return { result: "question", questions: [QUESTION] };
      },
    };
    const run = await dashboard[entryPoint](script);

    const [review] = run.sandboxes.filter((s) => s.ran.includes("review"));
    // The reviewer fell back to the model sandbox, and no sandbox that ran anything has the grant.
    assert.equal(review, run.sandboxes[0], entryPoint);
    for (const sandbox of run.sandboxes.filter((s) => s.ran.length))
      assert.equal(sandbox.options.machServicePrefixes, undefined, entryPoint);

    const [evidence] = await run.browserEvidence();
    const diagnostic = `${run.state.taskId}-review-1-browser-startup.log`;
    assert.equal(evidence!.diagnostic, diagnostic, entryPoint);
    const log = await readFile(
      join(
        dashboard.stateDirectory,
        "diagnostics",
        run.state.taskId,
        diagnostic
      ),
      "utf8"
    );
    assert.ok(log.includes(CHROMIUM_OUTPUT.trim()), entryPoint);

    seen = {
      status: run.state.status,
      reasonKind: run.state.reasonKind,
      questions: run.state.questions,
      evidence: { status: evidence!.status, error: evidence!.error },
      stderr: run.stderr.filter((line) =>
        line.startsWith("Browser validation")
      ),
      guidance,
    };
  });
  return seen!;
}

test(
  "a browser startup failure keeps its primary diagnostic and ends an unverified criterion as a question, in an implementation run as in a standalone review",
  { skip: unpatchedSkipReason() },
  async () => {
    const inline = await startupFailure("implement");
    const standalone = await startupFailure("reviewPullRequest");

    const { guidance, ...outcome } = inline;
    assert.deepEqual(outcome, {
      status: "needs-human",
      reasonKind: "question",
      questions: [QUESTION],
      evidence: { status: "unavailable", error: PRIMARY },
      stderr: [`Browser validation unavailable: ${PRIMARY}`],
    });
    assert.ok((guidance as string).includes(PRIMARY));
    assert.match(guidance as string, /unverified.*`question`/su);
    assert.deepEqual(standalone, inline);
  }
);
