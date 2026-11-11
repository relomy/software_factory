import assert from "node:assert/strict";
import { test } from "node:test";
import { provisionRegistration } from "./cirunner-registration.mjs";

const local = {
  agentId: 42,
  agentName: "software-factory-ci",
  gitHubUrl: "https://github.com/relomy/software_factory",
  workFolder: "_work",
};
const remote = {
  id: 42,
  name: "software-factory-ci",
  os: "macOS",
  status: "offline",
  busy: false,
  labels: ["self-hosted", "macOS", "ARM64", "software-factory-ci"].map(
    (name) => ({ name })
  ),
};

test("existing local registration must match the repository's live runner before acceptance", () => {
  for (const changed of [
    { ...local, gitHubUrl: "https://github.com/other/repo" },
    { ...local, agentName: "smoke" },
    { ...local, agentId: "42" },
  ]) {
    const calls = [];
    assert.throws(
      () =>
        provisionRegistration("--register", (command, args) => {
          calls.push([command, args]);
          return { status: 0, stdout: JSON.stringify(changed) };
        }),
      /identity/
    );
    assert.equal(calls.length, 1);
  }
  const calls = [];
  provisionRegistration("--verify", (command, args) => {
    calls.push([command, args]);
    return {
      status: 0,
      stdout:
        command === "gh"
          ? JSON.stringify(remote)
          : `\ufeff${JSON.stringify(local)}`,
    };
  });
  assert.equal(calls.length, 2);
  assert.ok(
    calls[1][1].includes("repos/relomy/software_factory/actions/runners/42")
  );
});

test("invalid token responses never reach registration, and registration errors never expose child output", () => {
  for (const token of [123, "", "token\nsecond-line", "$(command)"]) {
    assert.throws(
      () =>
        provisionRegistration("--register", (command, args) => {
          if (args.includes("--identity")) return { status: 0, stdout: "null" };
          assert.equal(command, "gh");
          return {
            status: 0,
            stdout: JSON.stringify({
              token,
              expires_at: new Date(Date.now() + 3600000).toISOString(),
            }),
          };
        }),
      /invalid or expired/
    );
  }
  assert.throws(
    () =>
      provisionRegistration("--register", (command, args) => {
        if (args.includes("--identity")) return { status: 0, stdout: "null" };
        if (command === "gh")
          return {
            status: 0,
            stdout: JSON.stringify({
              token: "secret-canary",
              expires_at: new Date(Date.now() + 3600000).toISOString(),
            }),
          };
        return { status: 1, stdout: "secret-canary", stderr: "secret-canary" };
      }),
    (error) =>
      /registration failed/.test(error.message) &&
      !error.message.includes("secret-canary")
  );
});

test("deleted, unavailable, relabeled or active registrations fail closed", () => {
  for (const response of [
    { status: 1, stderr: "private diagnostic" },
    { status: 0, stdout: "not JSON" },
    ...[
      { ...remote, id: 99 },
      { ...remote, name: "smoke" },
      { ...remote, labels: [{ name: "factory" }] },
      { ...remote, status: "online" },
      { ...remote, busy: true },
    ].map((value) => ({ status: 0, stdout: JSON.stringify(value) })),
  ]) {
    assert.throws(
      () =>
        provisionRegistration("--verify", (command) =>
          command === "gh"
            ? response
            : { status: 0, stdout: JSON.stringify(local) }
        ),
      /identity/
    );
  }
});

test("new registration acquires a short-lived token in the operator session and delivers only via stdin", () => {
  const calls = [];
  let reads = 0;
  provisionRegistration("--register", (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes("--identity"))
      return {
        status: 0,
        stdout: reads++ ? `\ufeff${JSON.stringify(local)}` : "null",
      };
    if (args.includes("POST"))
      return {
        status: 0,
        stdout: JSON.stringify({
          token: "secret-canary",
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        }),
      };
    if (args.includes("--register")) {
      assert.equal(options.input, "secret-canary\n");
      return { status: 0, stdout: "" };
    }
    return { status: 0, stdout: JSON.stringify(remote) };
  });
  assert.equal(
    calls.filter((call) => call.args.includes("--register")).length,
    1
  );
  assert.ok(
    calls.some(
      (call) =>
        call.command === "gh" &&
        call.args.includes(
          `${"repos/relomy/software_factory/actions/runners"}/registration-token`
        )
    )
  );
  for (const call of calls) {
    assert.ok(!JSON.stringify(call.args).includes("secret-canary"));
    assert.equal(call.options.env, undefined);
  }
});
