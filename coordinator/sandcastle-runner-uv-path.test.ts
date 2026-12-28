// The selected uv is first on the host `PATH` while each sandbox is created, whichever scope opens it: Seatbelt builds a
// sandbox's `PATH` from the host process as it is created, and checks and review sandboxes open after the model sandbox.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import test from "node:test";
import { GNU_SED_DIRECTORY } from "./gnu-sed.ts";
import {
  nativeFixture,
  nativeRunner,
  setupSandbox,
} from "./sandcastle-runner-native-fixtures.ts";

const UV = "/uv/selected/bin";

test("the model, checks, baseline checks and review sandboxes are each created with the selected uv first on PATH", async (t) => {
  const fixture = await nativeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const created: boolean[] = [];
  const sandbox = setupSandbox(fixture);
  const runner = nativeRunner(
    fixture,
    async () => {
      created.push(
        (process.env.PATH ?? "")
          .replace(`${GNU_SED_DIRECTORY}:`, "")
          .startsWith(`${runner.sandboxToolPath}:`),
      );
      return sandbox;
    },
    [],
    {
      selectUv: async () => ({ binDirectory: UV, provisioned: true }),
    },
  );
  const before = process.env.PATH;
  try {
    await runner.open();
    await runner.taskSandboxes!.withChecks(async () => {});
    await runner.taskSandboxes!.withBaselineChecks(
      fixture.head,
      async () => {},
    );
    await runner.taskSandboxes!.withReviewSandbox(
      (options) => options,
      async () => {},
    );
    // The selected uv, then the dotnet shim, then the Git tool, in every sandbox the run opens.
    assert.ok(runner.sandboxToolPath.startsWith(`${UV}:`));
    assert.match(runner.sandboxToolPath, /\/dotnet\/bin:/u);
    assert.deepEqual(created, [true, true, true, true]);
    assert.equal(process.env.PATH, before);
  } finally {
    await runner.close();
  }
});

test("a pin that cannot be met stops the run before any sandbox opens", async (t) => {
  const fixture = await nativeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  let created = 0;
  const runner = nativeRunner(
    fixture,
    async () => {
      created += 1;
      return setupSandbox(fixture);
    },
    [],
    {
      selectUv: async () => {
        throw new Error("uv environment error: pin <0.1");
      },
    },
  );
  try {
    await assert.rejects(runner.open(), /uv environment error: pin <0\.1/u);
    assert.equal(created, 0);
  } finally {
    await runner.close();
  }
});

test("GNU sed is first on PATH for the model and review sandboxes only, and its absence is logged once", async (t) => {
  const fixture = await nativeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  // The caller's PATH must not already hold GNU sed, whatever the developer's shell does; the original is restored
  // even if the test fails, so later tests see the PATH they started with.
  const originalPath = process.env.PATH;
  process.env.PATH = (originalPath ?? "")
    .split(":")
    .filter((directory) => directory !== GNU_SED_DIRECTORY)
    .join(":");
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  const installed = existsSync(GNU_SED_DIRECTORY);
  const paths: Record<string, string> = {};
  let scope = "model";
  const sandbox = setupSandbox(fixture);
  const runner = nativeRunner(fixture, async () => {
    paths[scope] = process.env.PATH ?? "";
    return sandbox;
  });
  const lines: string[] = [];
  const error = console.error;
  console.error = (line: string) => lines.push(line);
  try {
    await runner.open();
    console.error = error;
    const sandboxes = runner.taskSandboxes;
    assert.ok(sandboxes);
    scope = "checks";
    await sandboxes.withChecks(async () => {});
    scope = "baseline";
    await sandboxes.withBaselineChecks(fixture.head, async () => {});
    scope = "review";
    await sandboxes.withReviewSandbox(
      (options) => options,
      async () => {},
    );
    const entries = (name: string) => (paths[name] ?? "").split(":");
    // Where GNU sed is installed, the model and review sandboxes have it as the first entry; where it is not, absent.
    for (const name of ["model", "review"]) {
      if (installed)
        assert.equal(
          entries(name)[0],
          GNU_SED_DIRECTORY,
          `${name} sandbox: GNU sed is first on PATH`,
        );
      else
        assert.ok(
          !entries(name).includes(GNU_SED_DIRECTORY),
          `${name} sandbox: GNU sed is absent`,
        );
    }
    // The checks and baseline sandboxes never get it.
    for (const name of ["checks", "baseline"])
      assert.ok(
        !entries(name).includes(GNU_SED_DIRECTORY),
        `${name} sandbox: GNU sed is absent`,
      );
    assert.equal(
      lines.filter((line) => line.includes("GNU sed is not installed")).length,
      installed ? 0 : 1,
    );
  } finally {
    console.error = error;
    await runner.close();
  }
});
