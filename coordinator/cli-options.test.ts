import assert from "node:assert/strict";
import test from "node:test";
import { validateRunOptions } from "./cli-options.ts";
import type { CliOptions } from "./cli-options.ts";

const options = (overrides: Partial<CliOptions> = {}): CliOptions => ({
  runner: "fixture",
  deadlineMinutes: 15,
  ...overrides,
});
// A prebuilt request skips the --task/--issue presence checks, which these tests are not about.
const validate = (overrides: Partial<CliOptions>) =>
  validateRunOptions(options(overrides), { hasRequest: true });

test("a run without --review-pr passes the review checks, and --no-writers applies only to --implement-from-main", () => {
  assert.doesNotThrow(() => validate({}));
  assert.throws(
    () => validate({ noWriters: true }),
    /--issue and --no-writers apply only to --implement-from-main/,
  );
  assert.doesNotThrow(() =>
    validate({
      implementFromMain: true,
      repositoryPath: "/repo",
      noWriters: true,
    }),
  );
});

test("a --review-pr run needs a pull request number and --repo, and refuses writers-off and implementation flags", () => {
  const review = { reviewPullRequest: 7, repositoryPath: "/repo" };
  assert.doesNotThrow(() => validate(review));
  for (const reviewPullRequest of [0, -1, 1.5, Number.NaN])
    assert.throws(
      () => validate({ ...review, reviewPullRequest }),
      /--review-pr requires a pull request number/,
    );
  assert.throws(
    () => validate({ reviewPullRequest: 7 }),
    /--review-pr requires --repo/,
  );
  assert.throws(
    () => validate({ ...review, noWriters: true }),
    /--review-pr cannot be combined with --no-writers/,
  );
  for (const extra of [
    { implementFromMain: true },
    { resumeChecks: true },
    { issue: 29 },
  ])
    assert.throws(
      () => validate({ ...review, ...extra }),
      /--review-pr cannot be combined with --implement-from-main, --issue, or resume options/,
    );
});
