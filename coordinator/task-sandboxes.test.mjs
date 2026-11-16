import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes } from "./task-sandboxes.mjs";

function recorder({ exec } = {}) {
  const events = [];
  const sandbox = (name) => ({
    name,
    async close() {
      events.push(`close ${name}`);
    },
    async exec(command, options) {
      events.push(`exec ${name} ${command}`);
      return exec
        ? await exec(command, options)
        : { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const worktree = {
    async createSandbox({ sandbox: provider }) {
      events.push(`sandbox ${provider.scope}`);
      return sandbox(provider.scope);
    },
    async close() {
      events.push("close worktree");
    },
  };
  const request = {
    worktree: { cwd: "/repo", branch: "factory/t", baseBranch: "abc" },
    sandboxProvider: (options) => options,
    optionsFor: (scope) => ({ scope }),
    createWorktree: async (options) => {
      events.push(`worktree ${JSON.stringify(options)}`);
      return worktree;
    },
  };
  return { events, request, worktree };
}

test("one worktree backs a model sandbox opened up front; a checks sandbox is opened only when checks run", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  assert.deepEqual(events, [
    `worktree ${JSON.stringify({
      cwd: "/repo",
      branchStrategy: {
        type: "branch",
        branch: "factory/t",
        baseBranch: "abc",
      },
    })}`,
    "sandbox model",
  ]);
  assert.equal(sandboxes.model.name, "model");

  const seen = await sandboxes.withChecks(async (checks) => {
    events.push("use");
    return checks.name;
  });
  assert.equal(seen, "checks");
  assert.deepEqual(events.slice(2), ["sandbox checks", "use", "close checks"]);
});

test("the worktree is prepared on the host after it exists and before any sandbox opens or setup runs", async () => {
  const { events, request, worktree } = recorder();
  worktree.worktreePath = "/repo/.sandcastle/worktrees/factory-t";
  await openTaskSandboxes({
    ...request,
    prepareWorktree: async (worktreePath) => {
      events.push(`prepare ${worktreePath}`);
    },
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  assert.deepEqual(events.slice(1), [
    "prepare /repo/.sandcastle/worktrees/factory-t",
    "sandbox model",
    "exec model npm ci",
  ]);
  assert.ok(events[0].startsWith("worktree "), "the worktree exists first");
});

test("a failing worktree preparation closes the worktree and opens no sandbox", async () => {
  const { events, request } = recorder();
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      prepareWorktree: async () => {
        throw new Error("cannot prepare");
      },
    }),
    /cannot prepare/
  );
  assert.deepEqual(events.slice(1), ["close worktree"]);
});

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
  const records = [];
  const { request } = recorder({
    exec: async (_command, options) => {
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
    ["started", "finished"]
  );
  assert.equal(records[0].workingDirectory, "/repo");
  assert.equal(records[0].command, "npm run setup");
  assert.equal(records[1].exitCode, 0);
  assert.equal(records[1].timedOut, false);
  assert.equal(records[1].stdout, "installed dependencies");
  assert.equal(
    records[1].stderr,
    "error: could not write config file: Operation not permitted"
  );
  assert.equal(records[1].stderrAvailable, true);
  assert.ok(records[1].durationMs >= 0);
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
    (_, index) => `line ${index}`
  ).join("\n");
  const records = [];
  const { request } = recorder({
    exec: async (_command, options) => {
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
    ["started", "finished"]
  );
  assert.equal(records.at(-1).stdout, output);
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

test("each checks attempt opens a new checks sandbox and runs the setup in it again, so setup sees the current head", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("attempt 1"));
  await sandboxes.withChecks(async () => events.push("attempt 2"));
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "attempt 1",
    "close checks",
    "sandbox checks",
    "exec checks npm ci",
    "attempt 2",
    "close checks",
  ]);
});

test("the baseline checks sandbox runs the setup commands before it is used", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => {},
    setupCommands: ["npm ci", "npm run build"],
    setupTimeoutMs: 300_000,
  });
  events.length = 0;
  await sandboxes.withBaselineChecks("def", async () => events.push("use"));
  assert.deepEqual(events.slice(1), [
    "sandbox checks",
    "exec checks npm ci",
    "exec checks npm run build",
    "use",
    "close checks",
    "close worktree",
  ]);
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

test("a checks setup failure closes that sandbox, names the command, skips use, and leaves nothing cached for the next attempt", async () => {
  let failing = false;
  const { events, request } = recorder({
    exec: async () =>
      failing
        ? { exitCode: 3, stdout: "", stderr: "lockfile out of date" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  await sandboxes.withChecks(async () => {});
  failing = true;
  events.length = 0;
  await assert.rejects(
    sandboxes.withChecks(async () => events.push("use")),
    (error) => {
      assert.match(error.message, /checks sandbox/);
      assert.deepEqual(error.setupFailure, {
        command: "npm ci",
        exitCode: 3,
        timedOut: false,
        output: "lockfile out of date",
      });
      return true;
    }
  );
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "close checks",
  ]);
  failing = false;
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("use"));
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "use",
    "close checks",
  ]);
});

test("a baseline setup failure closes the sandbox, worktree and branch, skips use, and names the command", async () => {
  let failing = false;
  const { events, request } = recorder({
    exec: async () =>
      failing
        ? { exitCode: 4, stdout: "", stderr: "no network" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => events.push("discard"),
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  failing = true;
  events.length = 0;
  await assert.rejects(
    sandboxes.withBaselineChecks("def", async () => events.push("use")),
    (error) => {
      assert.equal(error.setupFailure.command, "npm ci");
      assert.equal(error.setupFailure.exitCode, 4);
      return true;
    }
  );
  assert.deepEqual(events.slice(-3), [
    "close checks",
    "close worktree",
    "discard",
  ]);
  assert.ok(!events.includes("use"));
});

test("setup commands without a time limit are refused before anything is opened", async () => {
  const { events, request } = recorder();
  await assert.rejects(
    openTaskSandboxes({ ...request, setupCommands: ["npm ci"] }),
    /setupTimeoutMs/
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
    (error) => {
      assert.match(error.message, /npm run build/);
      assert.match(error.message, /exit code 7/);
      assert.deepEqual(error.setupFailure, {
        command: "npm run build",
        exitCode: 7,
        timedOut: false,
        output: "building\nboom",
      });
      return true;
    }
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
    (error) => {
      assert.match(error.message, /exit code 7/);
      assert.doesNotMatch(error.message, /disk full/);
      return true;
    }
  );
});

test("a setup command over the time limit fails the open with the partial output it printed, closing the sandbox and worktree", async () => {
  const records = [];
  const { events, request } = recorder({
    exec: (_command, options) => {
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
    (error) => {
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
    }
  );
  assert.deepEqual(events.slice(-2), ["close model", "close worktree"]);
  assert.ok(!events.includes("exec model never runs"));
  assert.deepEqual(
    records.map(({ event }) => event),
    ["started", "finished"]
  );
  assert.equal(records.at(-1).stderrAvailable, false);
  assert.equal(records.at(-1).exitCode, null);
  assert.equal(records.at(-1).timedOut, true);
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

test("close ends a checks sandbox still in use, the model sandbox and then the worktree, and use's own cleanup does not close it twice", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  events.length = 0;
  await sandboxes.withChecks(async () => {
    await sandboxes.close();
  });
  assert.deepEqual(events, [
    "sandbox checks",
    "close checks",
    "close model",
    "close worktree",
  ]);
});

test("failed sandbox cleanup retains the worktree and remains failed on repeated close", async () => {
  const { events, request, worktree } = recorder();
  const create = worktree.createSandbox;
  worktree.createSandbox = async (options) => {
    const sandbox = await create(options);
    sandbox.close = async () => {
      throw new Error("model close failed");
    };
    return sandbox;
  };
  const sandboxes = await openTaskSandboxes(request);
  await assert.rejects(sandboxes.close(), /model close failed/);
  assert.ok(!events.includes("close worktree"));
  await assert.rejects(sandboxes.close(), /model close failed/);
  assert.ok(!events.includes("sandbox checks"));
});

test("setup cleanup failure is reported even before the sandbox handle is returned", async () => {
  const { request, worktree, events } = recorder({
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "setup failed" }),
  });
  const create = worktree.createSandbox;
  worktree.createSandbox = async (options) => {
    const sandbox = await create(options);
    sandbox.close = async () => {
      throw new Error("close failed");
    };
    return sandbox;
  };
  let cleanupFailure;
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["setup"],
      setupTimeoutMs: 1000,
      onCleanupFailure: (error) => {
        cleanupFailure = error;
      },
    }),
    /close failed/
  );
  assert.match(cleanupFailure.message, /close failed/);
  assert.ok(!events.includes("close worktree"));
});

test("a baseline checks sandbox is a throwaway worktree at the commit, closed and discarded after use, leaving the task worktree alone", async () => {
  const { events, request } = recorder();
  const discarded = [];
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async (discard) => {
      events.push("discard");
      discarded.push(discard);
    },
  });
  events.length = 0;

  const seen = await sandboxes.withBaselineChecks("def", async (sandbox) => {
    events.push("use");
    return sandbox.name;
  });

  assert.equal(seen, "checks");
  assert.deepEqual(events, [
    `worktree ${JSON.stringify({
      cwd: "/repo",
      branchStrategy: {
        type: "branch",
        branch: "factory/t-baseline",
        baseBranch: "def",
      },
    })}`,
    "sandbox checks",
    "use",
    "close checks",
    "close worktree",
    "discard",
  ]);
  assert.deepEqual(discarded, [
    { worktreePath: undefined, branch: "factory/t-baseline" },
  ]);
});

test("a baseline checks sandbox is still discarded when its use throws", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => events.push("discard"),
  });
  events.length = 0;
  await assert.rejects(
    sandboxes.withBaselineChecks("def", async () => {
      throw new Error("checks blew up");
    }),
    /checks blew up/
  );
  assert.deepEqual(events.slice(-3), [
    "close checks",
    "close worktree",
    "discard",
  ]);
});

test("a checks sandbox is still closed when its use throws, and the next attempt opens a fresh one", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  events.length = 0;
  await assert.rejects(
    sandboxes.withChecks(async () => {
      throw new Error("checks blew up");
    }),
    /checks blew up/
  );
  assert.deepEqual(events, ["sandbox checks", "close checks"]);
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("use"));
  assert.deepEqual(events, ["sandbox checks", "use", "close checks"]);
});

test("a run aborted during the checks sandbox's setup closes that sandbox and never runs use", async () => {
  let hang = false;
  const { events, request } = recorder({
    exec: () =>
      hang
        ? new Promise(() => {})
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
  });
  const controller = new AbortController();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
    signal: controller.signal,
  });
  hang = true;
  events.length = 0;
  const checking = sandboxes.withChecks(async () => events.push("use"));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("Received SIGINT"));
  await assert.rejects(checking, /Received SIGINT/);
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "close checks",
  ]);
});

test("a model sandbox that fails to start does not leave the worktree behind", async () => {
  const { events, request, worktree } = recorder();
  worktree.createSandbox = async () => {
    throw new Error("Seatbelt denied");
  };
  await assert.rejects(openTaskSandboxes(request), /Seatbelt denied/);
  assert.ok(events.includes("close worktree"));
});
