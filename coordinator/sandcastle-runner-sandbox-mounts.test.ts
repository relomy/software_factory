// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { nativeSandboxOptions } from "./native-sandbox-options.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { noModelTurnScripted, PROVIDERS } from "./sandcastle-runner-fakes.ts";
import type { WorktreeSandbox } from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";
import {
  nativeFixture,
  nativeRunner,
} from "./sandcastle-runner-native-fixtures.ts";

type SandboxOptions = ReturnType<typeof nativeSandboxOptions>;
const isSandboxOptions = (value: unknown): value is SandboxOptions =>
  isRecord(value) && isRecord(value.env) && Array.isArray(value.mounts);

// The options the runner handed the sandbox provider for a sandbox it opens.
function openedOptions(request: { sandbox: unknown }) {
  const { sandbox } = request;
  assert.ok(isRecord(sandbox));
  assert.ok(isSandboxOptions(sandbox.options));
  return sandbox.options;
}

// The two fields of a worktree sandbox that these tests never use.
const unused = { worktreePath: "", run: noModelTurnScripted };

// The exact keys below also show that a runner with no diff base leaves FACTORY_DIFF_BASE unset.
test("fixture: the sandbox env keeps the uv cache and the runtime mount but sets no Python project environment", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  assert.equal(options.env.UV_CACHE_DIR, "/task/cache");
  assert.deepEqual(Object.keys(options.env).sort(), [
    "CODEX_HOME",
    "DOTNET_CLI_HOME",
    "DOTNET_CLI_TELEMETRY_OPTOUT",
    "DOTNET_NOLOGO",
    "DOTNET_SKIP_FIRST_TIME_EXPERIENCE",
    "DOTNET_USE_POLLING_FILE_WATCHER",
    "MSBUILDDISABLENODEREUSE",
    "NUGET_HTTP_CACHE_PATH",
    "NUGET_PACKAGES",
    "NUGET_PLUGINS_CACHE_PATH",
    "UV_CACHE_DIR",
    "UseSharedCompilation",
    "XDG_RUNTIME_DIR",
  ]);
  assert.ok(
    options.mounts.some(
      (mount) => mount.hostPath === "/task/runtime" && !mount.readonly,
    ),
  );
  assert.ok(
    !options.mounts.some((mount) => mount.hostPath === "/tmp"),
    "the model sandbox has no host /tmp",
  );
});

test("fixture: dotnet and NuGet get task-owned paths inside the writable cache directory, with first-run noise off", () => {
  const { env, mounts } = nativeSandboxOptions({
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  assert.equal(env.DOTNET_CLI_HOME, "/task/cache/dotnet/cli-home");
  assert.equal(env.NUGET_PACKAGES, "/task/cache/dotnet/nuget-packages");
  assert.equal(
    env.NUGET_HTTP_CACHE_PATH,
    "/task/cache/dotnet/nuget-http-cache",
  );
  assert.equal(
    env.NUGET_PLUGINS_CACHE_PATH,
    "/task/cache/dotnet/nuget-plugins-cache",
  );
  for (const name of [
    "DOTNET_SKIP_FIRST_TIME_EXPERIENCE",
    "DOTNET_NOLOGO",
    "DOTNET_CLI_TELEMETRY_OPTOUT",
  ])
    assert.equal(env[name], "1");
  assert.ok(
    mounts.some((mount) => mount.hostPath === "/task/cache" && !mount.readonly),
  );
});

test("fixture: every scope makes .NET poll for file changes, since the sandbox denies the FSEvents lookup that hangs its watcher", () => {
  for (const hostTemp of [false, true]) {
    const { env } = nativeSandboxOptions({
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      hostTemp,
    });
    assert.equal(env.DOTNET_USE_POLLING_FILE_WATCHER, "true");
  }
});

test("fixture: every scope turns MSBuild node reuse off, so a sandboxed build never joins a node started outside", () => {
  for (const hostTemp of [false, true]) {
    const { env } = nativeSandboxOptions({
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      hostTemp,
    });
    assert.equal(env.MSBUILDDISABLENODEREUSE, "1");
  }
});

// A nested `dotnet` can bypass the shim and its -p:UseSharedCompilation=false; MSBuild reads the variable as the property.
test("fixture: every scope turns the shared compiler server off, so a sandboxed build never joins one started outside", () => {
  for (const hostTemp of [false, true]) {
    const { env } = nativeSandboxOptions({
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      hostTemp,
    });
    assert.equal(env.UseSharedCompilation, "false");
  }
});

test("fixture: every scope gets the same XDG_RUNTIME_DIR inside the task runtime directory", () => {
  const scopes = [false, true].map((hostTemp) =>
    nativeSandboxOptions({
      codexHome: "/task/codex-home",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      hostTemp,
    }),
  );
  const [first, second] = scopes;
  assert.ok(first && second);
  assert.equal(first.env.XDG_RUNTIME_DIR, "/task/runtime/xdg-runtime");
  assert.equal(second.env.XDG_RUNTIME_DIR, first.env.XDG_RUNTIME_DIR);
  assert.deepEqual(second.env, first.env);
});

test("fixture: commands in the model, checks, baseline and review sandboxes see the runner's diff base, a full SHA, as FACTORY_DIFF_BASE", async () => {
  const fixture = await nativeFixture();
  try {
    const opened: WorktreeSandbox[] = [];
    // Answers the runner's own probes and runs the commands under test with the env its sandbox was opened with, as
    // the native provider does.
    const sandboxFor = (options: SandboxOptions): WorktreeSandbox => ({
      ...unused,
      async exec(command: string) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        if (!command.includes("FACTORY_DIFF_BASE"))
          return {
            exitCode: 0,
            stdout: command.startsWith("git") ? "" : "[]",
            stderr: "",
          };
        const result = spawnSync("sh", ["-c", command], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...options.env },
        });
        return {
          exitCode: result.status ?? 1,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
      async close() {},
    });
    const runner = nativeRunner(
      fixture,
      async (request) => {
        const sandbox = sandboxFor(openedOptions(request));
        opened.push(sandbox);
        return sandbox;
      },
      [],
      { diffBase: fixture.head },
    );
    await runner.open();
    const { taskSandboxes } = runner;
    assert.ok(taskSandboxes);
    const seen = async (sandbox: WorktreeSandbox) =>
      (await sandbox.exec('printf %s "$FACTORY_DIFF_BASE"')).stdout;
    const [first] = opened;
    assert.ok(first);
    const model = await seen(first);
    const checks = await taskSandboxes.withChecks(seen);
    const baseline = await taskSandboxes.withBaselineChecks(fixture.head, seen);
    const review = await taskSandboxes.withReviewSandbox(
      (options) => options,
      seen,
    );
    assert.equal(opened.length, 4);
    assert.match(fixture.head, /^[a-f0-9]{40}$/);
    assert.deepEqual(
      { model, checks, baseline, review },
      {
        model: fixture.head,
        checks: fixture.head,
        baseline: fixture.head,
        review: fixture.head,
      },
    );
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: preparing the check environment on a Node-only worktree runs no python and returns the private temp root", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, () =>
      assert.fail("the check environment opens no sandbox"),
    );
    await mkdir(join(fixture.root, "runtime"));
    const commands: string[] = [];
    const sandbox = {
      async exec(command: string) {
        commands.push(command);
        const result = spawnSync("sh", ["-c", command], {
          cwd: fixture.source,
          encoding: "utf8",
        });
        return {
          exitCode: result.status ?? 1,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    };
    const tempRoot = await runner.prepareCheckEnvironment(sandbox);
    assert.equal(tempRoot, join(fixture.root, "runtime", "tmp"));
    assert.equal((await stat(tempRoot)).mode & 0o777, 0o700);
    assert.ok(
      commands.every((command) => !/python|venv/.test(command)),
      commands.join("\n"),
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// Only Codex gets a home in the sandbox environment.
for (const provider of PROVIDERS)
  test(`fixture: ${provider} model-phase sandbox options contain no host /tmp mount; only the checks sandbox mounts it`, async (t) => {
    withoutClaudeCodeTmpdir(t);
    const fixture = await nativeFixture();
    try {
      const created: SandboxOptions[] = [];
      const sandbox: WorktreeSandbox = {
        ...unused,
        async exec(command: string) {
          if (command === "git rev-parse HEAD")
            return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
          if (command.startsWith("touch "))
            return {
              exitCode: 1,
              stdout: "",
              stderr: "Operation not permitted",
            };
          return {
            exitCode: 0,
            stdout: command.startsWith("git") ? "" : "[]",
            stderr: "",
          };
        },
        async close() {},
      };
      const runner = nativeRunner(
        fixture,
        async (request) => {
          created.push(openedOptions(request));
          return sandbox;
        },
        [],
        { provider },
      );
      await runner.open();
      assert.ok(runner.taskSandboxes);
      const [modelOptions] = created;
      assert.ok(modelOptions);
      const tmpMounts = (options: SandboxOptions) =>
        options.mounts.filter((mount) => mount.hostPath === "/tmp");
      assert.deepEqual(tmpMounts(modelOptions), []);

      await runner.taskSandboxes.withChecks(async () => {});
      const checksOptions = created[1];
      assert.ok(checksOptions);
      assert.deepEqual(tmpMounts(checksOptions), [
        { hostPath: "/tmp", sandboxPath: "/tmp" },
      ]);
      // The two sandboxes differ only by that mount.
      assert.deepEqual(
        checksOptions.mounts.filter((mount) => mount.hostPath !== "/tmp"),
        modelOptions.mounts,
      );
      assert.deepEqual(checksOptions.env, modelOptions.env);
      // Automatic gc is off in both sandboxes (git env config), merged with the existing env.
      for (const options of [modelOptions, checksOptions]) {
        assert.equal(options.env.GIT_CONFIG_KEY_0, "gc.auto");
        assert.equal(options.env.GIT_CONFIG_VALUE_0, "0");
        assert.equal(
          Object.hasOwn(options.env, "CODEX_HOME"),
          provider === "codex",
        );
      }
      await runner.close();
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

test("fixture: the host xcrun cache file is mounted read-only so the /usr/bin/git shim stays silent for children with a scrubbed PATH", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
    xcrunCachePath: "/var/folders/ab/T/xcrun_db",
  });
  assert.deepEqual(
    options.mounts.filter((mount) => mount.hostPath.endsWith("xcrun_db")),
    [
      {
        hostPath: "/var/folders/ab/T/xcrun_db",
        sandboxPath: "/var/folders/ab/T/xcrun_db",
        readonly: true,
      },
    ],
  );
  const without = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  assert.ok(
    !without.mounts.some((mount) => mount.hostPath.endsWith("xcrun_db")),
  );
});

test("fixture: uv workspace metadata above the managed worktree is mounted read-only, not the whole checkout", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
    workspaceMetadataPaths: ["/app/pyproject.toml"],
  });
  assert.deepEqual(
    options.mounts.filter((mount) => mount.hostPath === "/app/pyproject.toml"),
    [
      {
        hostPath: "/app/pyproject.toml",
        sandboxPath: "/app/pyproject.toml",
        readonly: true,
      },
    ],
  );
  assert.ok(!options.mounts.some((mount) => mount.hostPath === "/app"));
});

test("fixture: both sandboxes mount the source HEAD, packed-refs and description read-only", async () => {
  const fixture = await nativeFixture();
  try {
    execFileSync("git", ["-C", fixture.source, "pack-refs", "--all"]);
    const created: SandboxOptions[] = [];
    const sandbox: WorktreeSandbox = {
      ...unused,
      async exec(command: string) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        return {
          exitCode: 0,
          stdout: command.startsWith("git") ? "" : "[]",
          stderr: "",
        };
      },
      async close() {},
    };
    const runner = nativeRunner(fixture, async (request) => {
      created.push(openedOptions(request));
      return sandbox;
    });
    await runner.open();
    assert.ok(runner.taskSandboxes);
    await runner.taskSandboxes.withChecks(async () => {});
    const gitDir = join(await realpath(fixture.source), ".git");
    assert.equal(created.length, 2);
    for (const options of created) {
      assert.deepEqual(
        options.mounts.filter((mount) => mount.hostPath.startsWith(gitDir)),
        ["HEAD", "packed-refs", "description"].map((name) => ({
          hostPath: join(gitDir, name),
          sandboxPath: join(gitDir, name),
          readonly: true,
        })),
      );
    }
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: the run's inputs folder is mounted read-only, and no inputs folder adds no mount", () => {
  const base = {
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  };
  const { mounts } = nativeSandboxOptions({
    ...base,
    inputsDirectory: "/state/inputs/task",
  });
  assert.deepEqual(
    mounts.filter((mount) => mount.hostPath === "/state/inputs/task"),
    [
      {
        hostPath: "/state/inputs/task",
        sandboxPath: "/state/inputs/task",
        readonly: true,
      },
    ],
  );
  assert.equal(nativeSandboxOptions(base).mounts.length, mounts.length - 1);
});

for (const provider of PROVIDERS)
  test(`fixture: ${provider} model sandbox mounts the task's downloaded images read-only and the checks sandbox does not`, async (t) => {
    withoutClaudeCodeTmpdir(t);
    const fixture = await nativeFixture();
    try {
      const created: SandboxOptions[] = [];
      const sandbox: WorktreeSandbox = {
        ...unused,
        async exec(command: string) {
          if (command === "git rev-parse HEAD")
            return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
          return {
            exitCode: 0,
            stdout: command.startsWith("git") ? "" : "[]",
            stderr: "",
          };
        },
        async close() {},
      };
      const inputs = join(fixture.root, "inputs", "task");
      const runner = nativeRunner(
        fixture,
        async (request) => {
          created.push(openedOptions(request));
          return sandbox;
        },
        [],
        { provider },
      );
      runner.task.input.images = {
        directory: inputs,
        images: [{ path: join(inputs, "image-1.png"), alt: "", place: "" }],
        failures: [],
      };
      await runner.open();
      assert.ok(runner.taskSandboxes);
      await runner.taskSandboxes.withChecks(async () => {});
      const [model, checks] = created;
      assert.ok(model && checks);
      const mounted = (options: SandboxOptions) =>
        options.mounts.filter((mount) => mount.hostPath === inputs);
      assert.deepEqual(mounted(model), [
        { hostPath: inputs, sandboxPath: inputs, readonly: true },
      ]);
      assert.deepEqual(mounted(checks), []);
      await runner.close();
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
