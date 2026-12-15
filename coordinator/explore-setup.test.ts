// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// The Explore fixture over a target whose `.factory.json` at its head holds `config`, recording what each runner is
// created with. `runs` decides what a runner does; the fixture's runner is replaced.
async function setupFixture(
  t: TestContext,
  config: Record<string, unknown> | undefined,
  runs: (setup: string[]) => Promise<unknown>,
) {
  const f = await exploreFixture(t);
  const repository = f.args[f.args.indexOf("--repo") + 1]!;
  if (config) {
    await writeFile(join(repository, ".factory.json"), JSON.stringify(config));
    git(repository, "add", ".factory.json");
    git(repository, "commit", "-m", "config");
  }
  const created: { checks: unknown; setup: string[] }[] = [];
  f.dependencies.createPhaseRunner = async (
    _options,
    _task,
    _directory,
    checks,
    setup,
  ) => {
    created.push({ checks, setup: setup as string[] });
    return {
      async run() {
        return runs(setup as string[]);
      },
    };
  };
  return { f, created };
}

test("Explore hands the target's setup commands, and no checks, to the runner", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async () => report,
  );
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(created, [{ checks: [], setup: ["uv sync --locked"] }]);
});

test("a failing setup ends in a completed report that names it, not a failed run", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async (setup) => {
      if (setup.length)
        throw Object.assign(new Error("Setup command failed"), {
          setupFailure: {
            command: "uv sync --locked",
            exitCode: 1,
            output: "",
          },
        });
      return structuredClone(report);
    },
  );
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(
    created.map(({ setup }) => setup),
    [["uv sync --locked"], []],
  );
  assert.equal(f.published.length, 1);
  const body = f.published[0]!;
  assert.match(body, /setup failed/);
  assert.match(body, /setup exited with code 1: uv sync --locked/);
  assert.match(body, /Checks for the operator/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "normal");
  assert.equal(state.publication.status, "published");
});

test("an error that is not a setup failure still fails the run", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async () => {
      throw new Error("model crashed");
    },
  );
  assert.notEqual(await main(f.args, f.dependencies), 0);
  assert.equal(created.length, 1);
});

test("a target without setup behaves as before", async (t) => {
  for (const config of [undefined, { checks: ["npm test"] }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    const { f, created } = await setupFixture(t, config, async () => report);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    assert.equal(await main(f.args, f.dependencies), 0);
    assert.deepEqual(created, [{ checks: [], setup: [] }]);
  }
});
