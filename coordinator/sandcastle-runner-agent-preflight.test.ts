// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import type { Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";

test("the implementation agent gets task-owned, owner-only temporary settings removed after the phase", async () => {
  let seen: Stats | { mode: number; isDirectory: boolean } | undefined;
  let agentEnv: Record<string, string> | undefined;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    agentEnv = agent.env;
    assert.ok(agentEnv?.TMPDIR);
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
    assert.ok(agentEnv?.TMPDIR);
    assert.ok(agentEnv.TMPPREFIX);
    assert.ok(
      agentEnv.TMPDIR.startsWith(join(harness.runtimeDirectory, "tmp")),
      agentEnv.TMPDIR,
    );
    assert.equal(agentEnv.TMPPREFIX, join(agentEnv.TMPDIR, "zsh-"));
    assert.deepEqual(seen, { mode: 0o700, isDirectory: true });
    await assert.rejects(stat(agentEnv.TMPDIR), { code: "ENOENT" });
  } finally {
    await harness.cleanup();
  }
});

test("a preflight probe runs git status and a zsh heredoc with task temporary settings before the model", async () => {
  let tmpdirAtModel: string | undefined;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    tmpdirAtModel = agent.env?.TMPDIR;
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
    const [gitStatus, heredoc] = harness.execCommands;
    assert.ok(gitStatus);
    assert.ok(heredoc);
    assert.match(gitStatus, /^TMPDIR='[^']+' TMPPREFIX='[^']+' git status/);
    assert.match(
      heredoc,
      /^TMPDIR='[^']+' TMPPREFIX='[^']+' (?:ZDOTDIR='[^']+' )?zsh -c /,
    );
    assert.match(heredoc, /cat > .*heredoc-probe.* <</);
    assert.match(heredoc, /cat .*heredoc-probe.* && rm /);
    assert.ok(tmpdirAtModel);
    const modelTmpdir = tmpdirAtModel;
    assert.ok(
      harness.execCommands.every((command) => command.includes(modelTmpdir)),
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
      (error: Error) => {
        assert.match(error.message, /preflight probe "git status" failed/);
        assert.match(
          error.message,
          new RegExp(`TMPDIR=${harness.runtimeDirectory}`),
        );
        assert.match(error.message, /TMPPREFIX=/);
        assert.match(error.message, /Operation not permitted/);
        return true;
      },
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
      /preflight probe "zsh heredoc/,
    );
    assert.equal(modelCalls, 0);

    harness.state.probeResult = (command) =>
      command.includes("git status")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: "wrong content\n", stderr: "" };
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      /preflight probe "zsh heredoc/,
    );
    assert.equal(modelCalls, 0);
  } finally {
    await harness.cleanup();
  }
});

test("the runner announces readiness for the first turn after the probe and before the model", async () => {
  const order: string[] = [];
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
      readyForFirstTurn: async () => {
        order.push("ready");
      },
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
        readyForFirstTurn: async () => {
          announced += 1;
        },
      }),
      /preflight probe/,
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
  // The sandbox's environment carries a provider key, so opening it is refused.
  harness.sandbox.providerKeys = ["OPENAI_API_KEY"];
  try {
    await assert.rejects(
      harness.runner.run("implementation", {
        ...harness.context,
        readyForFirstTurn: async () => {
          announced += 1;
        },
      }),
      /disallowed provider configuration/,
    );
    assert.equal(announced, 0);
  } finally {
    await harness.cleanup();
  }
});

const QUESTION_TURN = {
  stdout:
    '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
  commits: [],
  iterations: [{}],
};

test("a Claude phase's ZDOTDIR holds a .zshenv with the two zsh options and the hook, in the task directory", async () => {
  let seen: { env?: Record<string, string>; zshenv?: string; hook?: string } =
    {};
  const harness = await agentPhaseHarness(
    async ({ agent }) => {
      const zdotdir = agent.env?.ZDOTDIR;
      assert.ok(zdotdir);
      seen = {
        env: agent.env,
        zshenv: await readFile(join(zdotdir, ".zshenv"), "utf8"),
        hook: await readFile(join(zdotdir, "claude-bash-hook.ts"), "utf8"),
      };
      return QUESTION_TURN;
    },
    { provider: "claude" },
  );
  try {
    await harness.runner.run("implementation", harness.context);
    assert.equal(seen.zshenv, "setopt SH_WORD_SPLIT NO_NOMATCH\n");
    assert.ok(seen.hook);
    assert.match(seen.hook, /PreToolUse/u);
    const { env } = seen;
    assert.ok(env?.TMPDIR);
    assert.ok(env.ZDOTDIR);
    assert.equal(env.ZDOTDIR, join(env.TMPDIR, "claude-shell"));
    assert.equal(env.ZDOTDIR.startsWith(harness.runtimeDirectory), true);
    // Only the model's shell gets it: no other command the sandbox ran, such as setup or a check, sees `ZDOTDIR`.
    for (const command of harness.execCommands)
      if (!command.includes(" zsh -c "))
        assert.doesNotMatch(command, /ZDOTDIR/u);
  } finally {
    await harness.cleanup();
  }
});

test("a Codex phase gets no ZDOTDIR, no zsh options and no hook", async () => {
  let env: Record<string, string> | undefined;
  let temporaryEntries: string[] = [];
  const harness = await agentPhaseHarness(
    async ({ agent }) => {
      env = agent.env;
      const temp = agent.env?.TMPDIR;
      assert.ok(temp);
      temporaryEntries = await readdir(temp);
      return QUESTION_TURN;
    },
    { provider: "codex" },
  );
  try {
    await harness.runner.run("implementation", harness.context);
    assert.equal(env?.ZDOTDIR, undefined);
    assert.equal(temporaryEntries.includes("claude-shell"), false);
    for (const command of harness.execCommands)
      assert.doesNotMatch(command, /ZDOTDIR/u);
  } finally {
    await harness.cleanup();
  }
});
