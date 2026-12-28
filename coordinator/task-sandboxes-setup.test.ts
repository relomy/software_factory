import assert from "node:assert/strict";
import test from "node:test";
import { hostPreparationFailureOf } from "./sandbox-setup.ts";
import { openTaskSandboxes } from "./task-sandboxes.ts";
import { recorder, isSetupFailureError } from "./task-sandboxes-fixtures.ts";
import type { SetupDiagnostic } from "./sandbox-setup.ts";

type OpenRequest = Parameters<
  typeof openTaskSandboxes<
    Awaited<
      ReturnType<ReturnType<typeof recorder>["worktree"]["createSandbox"]>
    >,
    { scope: string }
  >
>[0];

// Sandcastle 0.14.0's `createSandbox` hooks ignore a non-zero exit and `timeoutMs` and run entries in
// parallel (probed on Seatbelt), so the setup commands run through `exec` here instead, one at a time.
test("setup commands run in file order in the model sandbox before it is handed out", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci", "npm run build"],
    setupTimeoutMs: 300_000,
  });
  assert.deepEqual(events.slice(1), [
    "sandbox model",
    "exec model npm ci",
    "exec model npm run build",
  ]);
  assert.equal(sandboxes.model.name, "model");
});

test("successful setup records stdout and stderr so non-fatal sandbox errors remain observable", async () => {
  const records: SetupDiagnostic[] = [];
  const { request } = recorder({
    exec: async (_command, options) => {
      assert.ok(options);
      options.onLine("installed dependencies");
      return {
        exitCode: 0,
        stdout: "installed dependencies",
        stderr: "error: could not write config file: Operation not permitted",
      };
    },
  });
  await openTaskSandboxes({
    ...request,
    setupCommands: ["npm run setup"],
    setupTimeoutMs: 300_000,
    recordSetup: async (record) => records.push(record),
  });
  assert.deepEqual(
    records.map(({ event }) => event),
    ["started", "finished"],
  );
  const [started, finished] = records;
  assert.ok(started && finished);
  assert.equal(started.workingDirectory, "/repo");
  assert.equal(started.command, "npm run setup");
  assert.equal(finished.exitCode, 0);
  assert.equal(finished.timedOut, false);
  assert.equal(finished.stdout, "installed dependencies");
  assert.equal(
    finished.stderr,
    "error: could not write config file: Operation not permitted",
  );
  assert.equal(finished.stderrAvailable, true);
  assert.ok(finished.durationMs !== undefined && finished.durationMs >= 0);
});

test("model, head and baseline setup consume prepared inputs for their own revisions", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["uv sync --locked --all-groups"],
    setupTimeoutMs: 300_000,
    prepareSetup: async ({ revision }) => ({
      directory: `/inputs/${revision}`,
      gitConfig: `/inputs/${revision}/gitconfig`,
      gitOrigins: [],
      cleanup: async () => {
        events.push(`cleanup ${revision}`);
      },
    }),
    sandboxProvider: ({ scope, mounts }) => {
      const mount = mounts?.[0];
      assert.ok(mount);
      assert.equal(mount.readonly, true);
      return { scope: `${scope}:${mount.hostPath}` };
    },
  });
  await sandboxes.model.exec("model turn");
  await sandboxes.withChecks((sandbox) => sandbox.exec("exit 1"));
  await sandboxes.withBaselineChecks("base", (sandbox) =>
    sandbox.exec("check"),
  );
  assert.deepEqual(
    events.filter((event) => event.startsWith("sandbox")),
    [
      "sandbox model:/inputs/abc",
      "sandbox checks:/inputs/HEAD",
      "sandbox checks:/inputs/base",
    ],
  );
  assert.ok(events.includes("exec model:/inputs/abc model turn"));
  assert.ok(events.includes("exec checks:/inputs/HEAD exit 1"));
  for (const revision of ["abc", "HEAD", "base"])
    assert.ok(
      events.some(
        (event) =>
          event.includes(`GIT_CONFIG_GLOBAL='/inputs/${revision}/gitconfig'`) &&
          event.includes("uv sync --locked --all-groups"),
      ),
    );
  await sandboxes.close();
  assert.deepEqual(
    events.filter((event) =>
      /^(?:close (?:model|checks)|cleanup)/u.test(event),
    ),
    [
      "close checks:/inputs/HEAD",
      "cleanup HEAD",
      "close checks:/inputs/base",
      "cleanup base",
      "close model:/inputs/abc",
      "cleanup abc",
    ],
  );
});

test("setup succeeds when writing its final diagnostics fails", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
    recordSetup: (record) => {
      if (record.event === "finished") throw new Error("permission denied");
    },
  });

  assert.equal(sandboxes.model.name, "model");
  assert.ok(events.includes("exec model npm ci"));
});

test("large setup output is captured once instead of writing one diagnostic event per line", async () => {
  const output = Array.from(
    { length: 10_000 },
    (_, index) => `line ${index}`,
  ).join("\n");
  const records: SetupDiagnostic[] = [];
  const { request } = recorder({
    exec: async (_command, options) => {
      assert.ok(options);
      for (const line of output.split("\n")) options.onLine(line);
      return { exitCode: 0, stdout: output, stderr: "" };
    },
  });

  await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
    recordSetup: (record) => records.push(record),
  });

  assert.deepEqual(
    records.map(({ event }) => event),
    ["started", "finished"],
  );
  assert.equal(records.at(-1)?.stdout, output);
});

test("no setup commands means nothing is executed in the model sandbox", async () => {
  const { events, request } = recorder();
  await openTaskSandboxes({
    ...request,
    setupCommands: [],
    setupTimeoutMs: 300_000,
  });
  assert.ok(!events.some((event) => event.startsWith("exec")));
});

test("empty setup passes no setup commands to any sandbox", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => {},
    setupCommands: [],
  });
  await sandboxes.withChecks(async () => {});
  await sandboxes.withBaselineChecks("def", async () => {});
  assert.ok(!events.some((event) => event.startsWith("exec")));
});

test("setup commands without a time limit are refused before anything is opened", async () => {
  const { events, request } = recorder();
  await assert.rejects(
    openTaskSandboxes({ ...request, setupCommands: ["npm ci"] }),
    /setupTimeoutMs/,
  );
  assert.deepEqual(events, []);
});

test("a failing setup command stops the rest, closes the sandbox and worktree, and names the command and exit code", async () => {
  const { events, request } = recorder({
    exec: async (command) =>
      command === "npm run build"
        ? { exitCode: 7, stdout: "building", stderr: "boom" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["npm ci", "npm run build", "never runs"],
      setupTimeoutMs: 300_000,
    }),
    (error: unknown) => {
      assert.ok(isSetupFailureError(error));
      assert.match(error.message, /npm run build/);
      assert.match(error.message, /exit code 7/);
      assert.deepEqual(error.setupFailure, {
        command: "npm run build",
        exitCode: 7,
        timedOut: false,
        output: "building\nboom",
      });
      return true;
    },
  );
  assert.deepEqual(events.slice(2), [
    "exec model npm ci",
    "exec model npm run build",
    "close model",
    "close worktree",
  ]);
});

test("a diagnostic write failure does not replace the setup failure", async () => {
  const { request } = recorder({
    exec: async () => ({
      exitCode: 7,
      stdout: "setup output",
      stderr: "failed",
    }),
  });

  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["npm run setup"],
      setupTimeoutMs: 300_000,
      recordSetup: (record) => {
        if (record.event === "finished") throw new Error("disk full");
      },
    }),
    (error: Error) => {
      assert.match(error.message, /exit code 7/);
      assert.doesNotMatch(error.message, /disk full/);
      return true;
    },
  );
});

test("a setup command over the time limit fails the open with the partial output it printed, closing the sandbox and worktree", async () => {
  const records: SetupDiagnostic[] = [];
  const { events, request } = recorder({
    exec: (_command, options) => {
      assert.ok(options);
      options.onLine("installing dependencies");
      options.onLine("still installing");
      return new Promise(() => {});
    },
  });
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["npm ci", "never runs"],
      setupTimeoutMs: 5,
      recordSetup: (record) => records.push(record),
    }),
    (error: unknown) => {
      assert.ok(isSetupFailureError(error));
      assert.match(error.message, /npm ci/);
      assert.match(error.message, /5ms/);
      assert.deepEqual(error.setupFailure, {
        command: "npm ci",
        exitCode: null,
        timedOut: true,
        timeoutMs: 5,
        output: "installing dependencies\nstill installing",
      });
      return true;
    },
  );
  assert.deepEqual(events.slice(-2), ["close model", "close worktree"]);
  assert.ok(!events.includes("exec model never runs"));
  assert.deepEqual(
    records.map(({ event }) => event),
    ["started", "finished"],
  );
  assert.equal(records.at(-1)?.stderrAvailable, false);
  assert.equal(records.at(-1)?.exitCode, null);
  assert.equal(records.at(-1)?.timedOut, true);
});

test("an aborted run interrupts a running setup command", async () => {
  const { events, request } = recorder({ exec: () => new Promise(() => {}) });
  const controller = new AbortController();
  const opening = openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("Received SIGINT"));
  await assert.rejects(opening, /Received SIGINT/);
  assert.deepEqual(events.slice(-2), ["close model", "close worktree"]);
});

test("a failure to prepare the setup inputs is tagged as the host's, and a sandbox failure or an abort is not", async () => {
  const hostFailure = new Error("fetch failed");
  const { request } = recorder();
  const open = (overrides: Partial<OpenRequest>) =>
    openTaskSandboxes({
      ...request,
      setupCommands: ["npm ci"],
      setupTimeoutMs: 300_000,
      ...overrides,
    });
  await assert.rejects(
    open({
      prepareSetup: async () => {
        throw hostFailure;
      },
    }),
    (error) => error === hostFailure && hostPreparationFailureOf(error),
  );
  const sandboxFailure = new Error("sandbox did not start");
  await assert.rejects(
    open({
      prepareSetup: async () => ({
        directory: "/inputs",
        gitConfig: "/inputs/gitconfig",
        gitOrigins: [],
        async cleanup() {},
      }),
      sandboxProvider: () => {
        throw sandboxFailure;
      },
    }),
    (error) => error === sandboxFailure && !hostPreparationFailureOf(error),
  );
  const controller = new AbortController();
  const aborted = new Error("aborted");
  await assert.rejects(
    open({
      signal: controller.signal,
      prepareSetup: async () => {
        controller.abort();
        throw aborted;
      },
    }),
    (error) => error === aborted && !hostPreparationFailureOf(error),
  );
});

test("a frozen error from the host preparation is wrapped and the wrapper is tagged", async () => {
  const { request } = recorder();
  const frozen = Object.freeze(new Error("fetch failed"));
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["npm ci"],
      setupTimeoutMs: 300_000,
      prepareSetup: async () => {
        throw frozen;
      },
    }),
    (error: Error) =>
      error !== frozen &&
      error.cause === frozen &&
      error.message === "fetch failed" &&
      hostPreparationFailureOf(error) &&
      !hostPreparationFailureOf(frozen),
  );
});
