// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";

test("the implementation agent gets task-owned, owner-only temporary settings removed after the phase", async () => {
  let seen;
  let agentEnv;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    agentEnv = agent.env;
    seen = await stat(agentEnv.TMPDIR);
    seen = { mode: seen.mode & 0o777, isDirectory: seen.isDirectory() };
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.ok(
      agentEnv.TMPDIR.startsWith(join(harness.runtimeDirectory, "tmp")),
      agentEnv.TMPDIR
    );
    assert.equal(agentEnv.TMPPREFIX, join(agentEnv.TMPDIR, "zsh-"));
    assert.deepEqual(seen, { mode: 0o700, isDirectory: true });
    await assert.rejects(stat(agentEnv.TMPDIR), { code: "ENOENT" });
  } finally {
    await harness.cleanup();
  }
});

test("a preflight probe runs git status and a zsh heredoc with task temporary settings before the model", async () => {
  let tmpdirAtModel;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    tmpdirAtModel = agent.env.TMPDIR;
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.equal(harness.execCommands.length, 2);
    assert.match(
      harness.execCommands[0],
      /^TMPDIR='[^']+' TMPPREFIX='[^']+' git status/
    );
    assert.match(
      harness.execCommands[1],
      /^TMPDIR='[^']+' TMPPREFIX='[^']+' zsh -c /
    );
    assert.match(harness.execCommands[1], /cat > .*heredoc-probe.* <</);
    assert.match(harness.execCommands[1], /cat .*heredoc-probe.* && rm /);
    assert.ok(
      harness.execCommands.every((command) => command.includes(tmpdirAtModel))
    );
  } finally {
    await harness.cleanup();
  }
});

test("a failing probe stops the run before the model with an error naming the probe and TMPDIR", async () => {
  let modelCalls = 0;
  const harness = await agentPhaseHarness(async () => {
    modelCalls += 1;
    return { stdout: "", commits: [], iterations: [{}] };
  });
  harness.state.probeResult = (command) =>
    command.includes("git status")
      ? {
          exitCode: 1,
          stdout: "",
          stderr:
            "git: error: couldn't create cache file (errno=Operation not permitted)",
        }
      : { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /preflight probe "git status" failed/);
        assert.match(
          error.message,
          new RegExp(`TMPDIR=${harness.runtimeDirectory}`)
        );
        assert.match(error.message, /TMPPREFIX=/);
        assert.match(error.message, /Operation not permitted/);
        return true;
      }
    );
    assert.equal(modelCalls, 0);

    harness.state.probeResult = (command) =>
      command.includes("git status")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : {
            exitCode: 1,
            stdout: "",
            stderr:
              "zsh:1: can't create temp file for here document: operation not permitted",
          };
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      /preflight probe "zsh heredoc" failed/
    );
    assert.equal(modelCalls, 0);

    harness.state.probeResult = (command) =>
      command.includes("git status")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: "wrong content\n", stderr: "" };
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      /preflight probe "zsh heredoc" failed/
    );
    assert.equal(modelCalls, 0);
  } finally {
    await harness.cleanup();
  }
});

test("the runner announces readiness for the first turn after the probe and before the model", async () => {
  const order = [];
  const harness = await agentPhaseHarness(async () => {
    order.push("model");
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  const probe = harness.state.probeResult;
  harness.state.probeResult = (command) => {
    order.push("probe");
    return probe(command);
  };
  try {
    assert.equal(harness.runner.reportsReadiness, true);
    await harness.runner.run("implementation", {
      ...harness.context,
      readyForFirstTurn: async () => order.push("ready"),
    });
    assert.deepEqual(order, ["probe", "probe", "ready", "model"]);
  } finally {
    await harness.cleanup();
  }
});

test("a failing probe never announces readiness", async () => {
  let announced = 0;
  const harness = await agentPhaseHarness(async () => {
    throw new Error("the model must not run");
  });
  harness.state.probeResult = () => ({
    exitCode: 1,
    stdout: "",
    stderr: "denied",
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", {
        ...harness.context,
        readyForFirstTurn: async () => (announced += 1),
      }),
      /preflight probe/
    );
    assert.equal(announced, 0);
  } finally {
    await harness.cleanup();
  }
});

test("an API-key preflight rejection never announces readiness", async () => {
  let announced = 0;
  const harness = await agentPhaseHarness(async () => {
    throw new Error("the model must not run");
  });
  harness.runner.open = async () => {
    throw new Error(
      "Sandbox environment contains disallowed provider configuration"
    );
  };
  try {
    await assert.rejects(
      harness.runner.run("implementation", {
        ...harness.context,
        readyForFirstTurn: async () => (announced += 1),
      }),
      /disallowed provider configuration/
    );
    assert.equal(announced, 0);
  } finally {
    await harness.cleanup();
  }
});
