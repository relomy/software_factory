// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import plain from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { nativeFixture } from "./sandcastle-runner-native-fixtures.ts";
import { validatePublication } from "./publication-validation.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import { fixture } from "./publication-validation-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { makeWritable } from "./uv-tools.ts";

// A stand-in provisioned copy: a read-only directory whose `uv` reports 0.13.17. It sits under the home directory, as
// the real `uv-tools` root does, where a sandbox reads nothing unless it is granted.
async function provisionedCopy(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(homedir(), "factory-uv-tools-"));
  t.after(async () => {
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
  });
  const bin = join(root, "uv-tools", "uv-0.13.17", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "uv"), "#!/bin/sh\necho 'uv 0.13.17'\n");
  await chmod(join(bin, "uv"), 0o555);
  await chmod(bin, 0o555);
  return bin;
}

// Run inside a sandbox: the provisioned uv answers first on PATH, and a write beside it is refused.
const probe = (bin: string) =>
  `test "$(uv --version)" = "uv 0.13.17" && ! touch ${bin}/planted 2>/dev/null && ! test -e ${bin}/planted`;

test("the model and checks sandboxes run the selected uv and cannot write to it", async (t) => {
  const { root, source, codexHome, head } = await nativeFixture();
  t.after(async () => {
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
  });
  const bin = await provisionedCopy(t);
  const runner = new SandcastlePhaseRunner({
    task: { id: "uv-select", request: "fixture", input: { head } },
    repositoryPath: source,
    branch: "factory/uv-select",
    model: "none",
    codexHome,
    checks: ["true"],
    setup: [],
    diagnosticsDirectory: join(root, "diagnostics"),
    cacheDirectory: join(root, "cache"),
    runtimeDirectory: join(root, "runtime"),
    selectUv: async () => ({
      binDirectory: bin,
      version: "0.13.17",
      provisioned: true,
    }),
  });
  try {
    await runner.open();
    const exec = (sandbox: unknown) =>
      (sandbox as { exec(c: string): Promise<{ exitCode: number }> }).exec(
        probe(bin),
      );
    assert.equal((await exec(runner.sandbox)).exitCode, 0);
    let checks = -1;
    await runner.taskSandboxes!.withChecks(async (sandbox: unknown) => {
      checks = (await exec(sandbox)).exitCode;
    });
    assert.equal(checks, 0);
  } finally {
    await runner.close();
  }
});

plain(
  "a pin that cannot be met stops the run before any sandbox opens",
  async (t) => {
    const { root, source, codexHome, head } = await nativeFixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    const runner = new SandcastlePhaseRunner({
      task: { id: "uv-unmet", request: "fixture", input: { head } },
      repositoryPath: source,
      branch: "factory/uv-unmet",
      model: "none",
      codexHome,
      checks: ["true"],
      setup: [],
      diagnosticsDirectory: join(root, "diagnostics"),
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
      selectUv: async () => {
        throw new Error("uv environment error: pin <0.1");
      },
    });
    await assert.rejects(runner.open(), /uv environment error: pin <0\.1/);
    assert.equal(runner.sandbox, undefined);
  },
);

test("publication validation runs setup with the selected uv and cannot write to it", async (t) => {
  const f = await fixture(t);
  t.after(() => makeWritable(f.root));
  const bin = await provisionedCopy(t);
  const commit = f.commitInRun();
  await validatePublication({
    sourcePath: f.source,
    home: f.repo,
    commit,
    old: null,
    ref: "refs/heads/factory/issue-8",
    destination: f.remote,
    setupCommands: [probe(bin)],
    startingCommit: f.startingCommit,
    selectUv: async () => ({ binDirectory: bin, provisioned: true }),
    secrets: () => [],
    createSetupPreparer: privateGitSetup,
    git: (cwd, ...args) => git(cwd, ...args),
  });
});
