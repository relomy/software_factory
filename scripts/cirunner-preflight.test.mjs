import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("runner preparation rejects an unverified archive before account or filesystem changes", () => {
  const result = spawnSync(
    "bash",
    ["scripts/prepare-cirunner.sh", "--check", "/does-not-exist", "not-a-sha"],
    { encoding: "utf8" }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected a SHA-256/);
});

test("runner preparation rejects a changed package before any privileged operation", () => {
  const result = spawnSync(
    "bash",
    ["scripts/prepare-cirunner.sh", "--check", "package.json", "0".repeat(64)],
    { encoding: "utf8" }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checksum mismatch/);
});

test("the wizard rejects missing artifact arguments without prompting for privilege", () => {
  const result = spawnSync("bash", ["scripts/provision-cirunner.sh"], {
    encoding: "utf8",
    input: "",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /usage:/);
  assert.doesNotMatch(result.stdout, /Stage|password/i);
});

test(
  "macOS accepts the service and its runtime identity is unprivileged",
  { skip: process.platform !== "darwin" },
  () => {
    const result = spawnSync(
      "/usr/bin/plutil",
      [
        "-convert",
        "json",
        "-o",
        "-",
        "scripts/com.relomy.software-factory-ci.plist",
      ],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr);
    const service = JSON.parse(result.stdout);
    assert.equal(service.UserName, "cirunner");
    assert.equal(service.GroupName, "staff");
    assert.deepEqual(service.ProgramArguments, [
      "/usr/bin/env",
      "-i",
      "HOME=/Users/cirunner",
      "USER=cirunner",
      "LOGNAME=cirunner",
      "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "TMPDIR=/Users/cirunner/ci-tmp/",
      "ACTIONS_RUNNER_SVC=1",
      "/Users/cirunner/actions-runner/runsvc.sh",
    ]);
    assert.equal(service.EnvironmentVariables, undefined);
  }
);

test("sudo policy classification distinguishes denial, grants and query errors", () => {
  const classify = (status, output) =>
    spawnSync("bash", ["scripts/classify-cirunner-sudo.sh", String(status)], {
      encoding: "utf8",
      input: output,
    });
  for (const status of [0, 1]) {
    const result = classify(
      status,
      "User cirunner is not allowed to run sudo on minibot.\n"
    );
    assert.equal(result.status, 0, result.stderr);
  }
  const allowed = classify(
    0,
    "Matching Defaults entries for cirunner on minibot:\n    env_reset\n\nUser cirunner may run the following commands on minibot:\n    (ALL) ALL\n"
  );
  assert.equal(allowed.status, 1);
  assert.match(allowed.stderr, /has sudo grants/);
  const error = classify(1, "sudo: unable to initialize policy plugin\n");
  assert.equal(error.status, 1);
  assert.match(error.stderr, /Could not establish absence/);
  assert.doesNotMatch(error.stderr, /has sudo grants/);
});
