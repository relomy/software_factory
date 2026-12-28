// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { noModelTurnScripted } from "./sandcastle-runner-fakes.ts";
import {
  nativeFixture,
  nativeRunner,
  setupSandbox,
} from "./sandcastle-runner-native-fixtures.ts";

interface SetupFailureError extends Error {
  setupFailure: { command: string; exitCode: number };
}

function tmpdirFromCommand(command: string | undefined) {
  const match = command?.match(/^TMPDIR='([^']+)'/);
  assert.ok(match?.[1]);
  return match[1];
}

test("fixture: production git resolution still requires Command Line Tools via xcrun", () => {
  let call!: unknown[];
  // `execute` is declared to return `never` so it fits every overload of `execFileSync`; it returns a string.
  const stub = (path: string) => {
    function execute(...args: unknown[]): never;
    function execute(...args: unknown[]): string {
      call = args;
      return `${path}\n`;
    }
    return execute;
  };
  assert.equal(
    resolveCommandLineToolsGit(
      stub("/Library/Developer/CommandLineTools/usr/bin/git"),
    ),
    "/Library/Developer/CommandLineTools/usr/bin/git",
  );
  assert.deepEqual(call.slice(0, 2), ["/usr/bin/xcrun", ["--find", "git"]]);
  assert.throws(
    () =>
      resolveCommandLineToolsGit(stub("/Applications/Xcode.app/usr/bin/git")),
    /xcrun did not resolve Git inside Command Line Tools/,
  );
});

test("fixture: injected resolver means open() never invokes xcrun", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, async () => {
      throw new Error("stop");
    });
    await assert.rejects(runner.open(), /stop/);
    assert.ok(!runner.gitToolPath.includes("xcrun"));
    assert.notEqual(runner.resolveGitTool, resolveCommandLineToolsGit);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("phase runner gives the writer secrets to its host setup preparer", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const token = "fixture-writer-token";
  const requests: string[] = [];
  const runner = nativeRunner(fixture, async () => sandbox, [], {
    secrets: () => [token],
    setup: ["npm ci"],
    createSetupPreparer: ({ sourcePath, secrets }) => {
      assert.equal(sourcePath, fixture.source);
      assert.deepEqual(secrets(), [token]);
      return async ({ revision }) => {
        requests.push(revision);
      };
    },
  });
  try {
    await runner.open();
    assert.deepEqual(requests, [fixture.head]);
    assert.ok(sandbox.commands.includes("npm ci"));
  } finally {
    await runner.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("an Explore runner prepares its setup through the same host preparer Implement's runner gets", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const requests: string[] = [];
  const runner = nativeRunner(fixture, async () => sandbox, [], {
    exploration: true,
    checks: [],
    setup: ["uv sync --locked"],
    createSetupPreparer: ({ sourcePath }) => {
      assert.equal(sourcePath, fixture.source);
      return async ({ revision }) => {
        requests.push(revision);
      };
    },
  });
  try {
    await runner.open();
    assert.deepEqual(requests, [fixture.head]);
    assert.ok(sandbox.commands.includes("uv sync --locked"));
  } finally {
    await runner.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("native execution retains temporary directories and permits repeated successful close", async () => {
  const fixture = await nativeFixture();
  let agentTemp!: string;
  const sandbox = setupSandbox(fixture);
  const exec = sandbox.exec;
  sandbox.exec = async (command) =>
    command.includes("heredoc-probe")
      ? { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" }
      : exec(command);
  sandbox.run = async ({ agent }) => {
    const temp = agent.env?.TMPDIR;
    assert.ok(temp);
    agentTemp = temp;
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  };
  const runner = nativeRunner(fixture, async () => sandbox, [], {
    requiresTerminationConfirmation: () => true,
  });
  try {
    await runner.run("implementation", {
      currentHead: fixture.head,
      phaseAttempt: 1,
      observation: undefined,
      recordSourceGitNotes: () => {},
    });
    await runner.run("checks", {
      currentHead: fixture.head,
      observation: undefined,
      recordSourceGitNotes: () => {},
    });
    const checkCommand = sandbox.commands.find((command) =>
      /TMPDIR=.* true$/.test(command),
    );
    const checkTemp = tmpdirFromCommand(checkCommand);
    await runner.close();
    await runner.close();
    assert.ok((await stat(agentTemp)).isDirectory());
    assert.ok((await stat(checkTemp)).isDirectory());
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture execution removes check temporary directories and closes", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const runner = nativeRunner(fixture, async () => sandbox);
  try {
    await mkdir(join(fixture.root, "runtime", "tmp"), { recursive: true });
    await runner.run("checks", {
      currentHead: fixture.head,
      observation: undefined,
      recordSourceGitNotes: () => {},
    });
    const command = sandbox.commands.find((value) =>
      /TMPDIR=.* true$/.test(value),
    );
    const directory = tmpdirFromCommand(command);
    await assert.rejects(stat(directory), { code: "ENOENT" });
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: implementation opens Sandcastle's native named-branch worktree in the source checkout without an external clone", async () => {
  const fixture = await nativeFixture();
  try {
    let received!: { sandbox: unknown };
    const worktrees: unknown[] = [];
    const sandbox = {
      worktreePath: fixture.source,
      run: noModelTurnScripted,
      async exec(command: string) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        if (command.startsWith("git status"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
      async close() {},
    };
    const runner = nativeRunner(
      fixture,
      async (options) => {
        received = options;
        return sandbox;
      },
      worktrees,
    );
    await runner.open();
    assert.deepEqual(worktrees, [
      {
        cwd: fixture.source,
        branchStrategy: {
          type: "branch",
          branch: "factory/native-test",
          baseBranch: fixture.head,
        },
      },
    ]);
    const sandboxOption = received.sandbox;
    assert.ok(isRecord(sandboxOption));
    assert.equal(sandboxOption.provider, "fixture-seatbelt");
    const providerOptions = sandboxOption.options;
    assert.ok(isRecord(providerOptions));
    assert.ok(isRecord(providerOptions.env));
    assert.equal(providerOptions.env.UV_CACHE_DIR, join(fixture.root, "cache"));
    await assert.rejects(stat(join(fixture.root, "runtime", "repository")), {
      code: "ENOENT",
    });
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: native worktree setup failure is reported as observed, with no clone fallback", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, async () => {
      throw new Error("Seatbelt denied worktree");
    });
    await assert.rejects(runner.open(), /Seatbelt denied worktree/);
    await assert.rejects(stat(join(fixture.root, "runtime", "repository")), {
      code: "ENOENT",
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: the setup commands run in the model sandbox before the model preflights, one at a time in file order", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture);
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["npm ci", "npm run build"],
    });
    await runner.open();
    assert.deepEqual(sandbox.commands, ["npm ci", "npm run build"]);
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup command leaves no open sandbox", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture, { setupResult: { exitCode: 9 } });
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["npm ci"],
    });
    await assert.rejects(
      runner.run("implementation", {
        observation: undefined,
        recordSourceGitNotes: () => {},
      }),
      (error: SetupFailureError) => {
        assert.equal(error.setupFailure.command, "npm ci");
        assert.equal(error.setupFailure.exitCode, 9);
        return true;
      },
    );
    assert.equal(runner.sandbox, undefined);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: setup that leaves tracked or unignored files fails with a message about ignoring its output", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture);
    const exec = sandbox.exec;
    sandbox.exec = async (command) =>
      command.startsWith("git status")
        ? { exitCode: 0, stdout: "?? setup.marker\n", stderr: "" }
        : exec(command);
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["touch setup.marker"],
    });
    await assert.rejects(
      runner.open(),
      /Setup left uncommitted changes[\s\S]*gitignore[\s\S]*\?\? setup\.marker/,
    );
    assert.equal(runner.sandbox, undefined);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("the sandbox opens with the dotnet shim, then the Git tool, first on PATH, and the host PATH is restored after", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const hostPath = process.env.PATH;
  const seen: (string | undefined)[] = [];
  const runner = nativeRunner(fixture, async () => {
    seen.push(process.env.PATH);
    return sandbox;
  }, []);
  try {
    await runner.open();
    const shim = join(fixture.root, "cache", "dotnet", "bin");
    assert.equal(
      runner.sandboxToolPath,
      `${shim}:${dirname(runner.gitToolPath)}`,
    );
    assert.ok(seen.length > 0);
    for (const path of seen)
      assert.ok(path?.startsWith(`${runner.sandboxToolPath}:`), path);
    assert.ok((await stat(join(shim, "dotnet"))).isFile());
    assert.equal(process.env.PATH, hostPath);
  } finally {
    await runner.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a checks sandbox, opened after the runner, also opens with the dotnet shim first on PATH, and the host PATH is restored after", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const hostPath = process.env.PATH;
  const seen: (string | undefined)[] = [];
  const runner = nativeRunner(fixture, async () => {
    seen.push(process.env.PATH);
    return sandbox;
  }, []);
  try {
    await runner.open();
    const opened = seen.length;
    assert.ok(runner.taskSandboxes);
    await runner.taskSandboxes.withChecks(async () => {
      assert.equal(process.env.PATH, hostPath);
    });
    assert.ok(seen.length > opened);
    for (const path of seen.slice(opened))
      assert.ok(path?.startsWith(`${runner.sandboxToolPath}:`), path);
    assert.equal(process.env.PATH, hostPath);
  } finally {
    await runner.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
