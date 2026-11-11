import { appendFileSync, readFileSync } from "node:fs";

try {
  const manual = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
  const override = manual
    ? process.env.CI_RUNNER_OVERRIDE || "default"
    : "default";
  const mode =
    override === "default" ? process.env.CI_RUNNER_MODE || "hosted" : override;
  if (mode !== "hosted" && mode !== "self-hosted") {
    throw new Error(
      "Invalid CI runner mode: use hosted or self-hosted (or unset CI_RUNNER_MODE)."
    );
  }
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const isPullRequest =
    process.env.GITHUB_EVENT_NAME === "pull_request" || !!event.pull_request;
  if (
    mode === "self-hosted" &&
    isPullRequest &&
    event.pull_request?.head?.repo?.full_name !== process.env.GITHUB_REPOSITORY
  ) {
    throw new Error(
      "Fork PRs require explicit hosted validation (#97); they cannot use the CI Mac."
    );
  }
  if (
    mode === "self-hosted" &&
    !manual &&
    process.env.CI_SELF_HOSTED_ENABLED !== "true"
  ) {
    throw new Error(
      "Automatic self-hosted CI is gated pending #98 live acceptance."
    );
  }
  const runner =
    mode === "self-hosted"
      ? ["self-hosted", "macOS", "software-factory-ci"]
      : ["ubuntu-latest"];
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `runner=${JSON.stringify(runner)}\n`
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
