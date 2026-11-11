import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function select(
  env = {},
  event = {
    pull_request: { head: { repo: { full_name: "relomy/software_factory" } } },
  }
) {
  const dir = mkdtempSync(join(tmpdir(), "ci-selection-"));
  try {
    const eventPath = join(dir, "event.json");
    const output = join(dir, "output");
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(output, "");
    const result = spawnSync(
      process.execPath,
      ["scripts/select-ci-runner.mjs"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_REPOSITORY: "relomy/software_factory",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: output,
          ...env,
        },
      }
    );
    return { ...result, output: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("unset runner mode selects hosted Ubuntu", () => {
  const result = select();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, 'runner=["ubuntu-latest"]\n');
});

test("automatic self-hosted selection needs live acceptance, then uses only the CI Mac", () => {
  const blocked = select({ CI_RUNNER_MODE: "self-hosted" });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /#98/);
  assert.equal(blocked.output, "");
  const enabled = select({
    CI_RUNNER_MODE: "self-hosted",
    CI_SELF_HOSTED_ENABLED: "true",
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(
    enabled.output,
    'runner=["self-hosted","macOS","software-factory-ci"]\n'
  );
});

test("manual overrides apply only to dispatch and validate the effective mode", () => {
  for (const [env, runner] of [
    [{ CI_RUNNER_MODE: "hosted" }, '["ubuntu-latest"]'],
    [
      { GITHUB_EVENT_NAME: "workflow_dispatch", CI_RUNNER_OVERRIDE: "default" },
      '["ubuntu-latest"]',
    ],
    [
      {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        CI_RUNNER_OVERRIDE: "hosted",
        CI_RUNNER_MODE: "broken",
      },
      '["ubuntu-latest"]',
    ],
    [
      {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        CI_RUNNER_OVERRIDE: "self-hosted",
      },
      '["self-hosted","macOS","software-factory-ci"]',
    ],
    [
      {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        CI_RUNNER_OVERRIDE: "default",
        CI_RUNNER_MODE: "self-hosted",
      },
      '["self-hosted","macOS","software-factory-ci"]',
    ],
    [{ CI_RUNNER_OVERRIDE: "self-hosted" }, '["ubuntu-latest"]'],
  ]) {
    const result = select(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `runner=${runner}\n`);
  }
});

test("invalid effective values fail without emitting a runner", () => {
  for (const mode of [
    "macos-latest",
    "HOSTED",
    "SELF-HOSTED",
    " hosted",
    "default",
    "hosted\n",
  ]) {
    const result = select({
      CI_RUNNER_MODE: mode,
      CI_SELF_HOSTED_ENABLED: "true",
    });
    assert.equal(result.status, 1, mode);
    assert.match(result.stderr, /Invalid CI runner mode/);
    assert.equal(result.output, "");
  }
  const result = select({
    GITHUB_EVENT_NAME: "workflow_dispatch",
    CI_RUNNER_OVERRIDE: "bogus",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid CI runner mode/);
});

test("forks require deliberate hosted validation and can never select the Mac", () => {
  const fork = {
    pull_request: {
      head: { repo: { full_name: "contributor/software_factory" } },
    },
  };
  const hosted = select({ CI_RUNNER_MODE: "hosted" }, fork);
  assert.equal(hosted.status, 0, hosted.stderr);
  assert.equal(hosted.output, 'runner=["ubuntu-latest"]\n');
  for (const env of [
    { CI_RUNNER_MODE: "self-hosted", CI_SELF_HOSTED_ENABLED: "true" },
    {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      CI_RUNNER_OVERRIDE: "self-hosted",
    },
  ]) {
    const result = select(env, fork);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Fork PRs require explicit hosted validation/);
    assert.equal(result.output, "");
  }
  const deletedFork = select(
    { CI_RUNNER_MODE: "self-hosted", CI_SELF_HOSTED_ENABLED: "true" },
    { pull_request: { head: { repo: null } } }
  );
  assert.equal(deletedFork.status, 1);
  assert.equal(deletedFork.output, "");
});

test("trusted workflow-run routing excludes forks even with activation enabled", () => {
  const result = select(
    {
      GITHUB_EVENT_NAME: "workflow_run",
      CI_RUNNER_MODE: "self-hosted",
      CI_SELF_HOSTED_ENABLED: "true",
    },
    {
      workflow_run: {
        event: "pull_request",
        head_repository: { full_name: "contributor/fork" },
      },
    }
  );
  assert.equal(result.status, 1);
  assert.equal(result.output, "");
});

test("trusted automatic requests cannot use manual overrides to bypass activation or labels", () => {
  const event = {
    workflow_run: {
      event: "pull_request",
      head_repository: { full_name: "relomy/software_factory" },
    },
  };
  const env = {
    GITHUB_EVENT_NAME: "workflow_run",
    CI_RUNNER_MODE: "self-hosted",
    CI_RUNNER_OVERRIDE: "hosted",
  };
  const blocked = select(env, event);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.output, "");
  const enabled = select({ ...env, CI_SELF_HOSTED_ENABLED: "true" }, event);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(
    enabled.output,
    'runner=["self-hosted","macOS","software-factory-ci"]\n'
  );
});
