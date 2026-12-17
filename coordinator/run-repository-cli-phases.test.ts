// A new run's phases execute in its independent repository: deterministic CLI wiring over real temporary Git
// repositories and a fixture phase runner (no Seatbelt, no model).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import { withFixture } from "./run-repository-phases-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { fields } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("a new implementation run creates its repository before the runner sees it and hooks read it", () =>
  withFixture(async (fixture) => {
    const seen: [string, string | undefined][] = [];
    let head: string | undefined;
    const dependencies: MainDependencies = {
      createWriters: async () => {
        throw new Error("no writers");
      },
      async createPhaseRunner(options) {
        // The CLI names the source checkout; only the engine's context supplies the run repository.
        assert.equal(options.repositoryPath, fixture.source);
        return {
          async run(phase: string, context: PhaseContext) {
            seen.push([phase, context.runRepository?.repositoryPath]);
            assert.ok(
              context.runRepository,
              "every phase has a run repository",
            );
            const repository = context.runRepository.repositoryPath;
            if (phase === "implementation") {
              assert.ok(options.branch, "a run has a branch");
              git(repository, "checkout", "-q", options.branch);
              git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
              head = git(repository, "rev-parse", "HEAD");
              return { result: "implemented", head };
            }
            if (phase === "checks") return { result: "passed" };
            return { result: "reviewed", reviewedHead: context.currentHead };
          },
        };
      },
    };
    const log = console.log;
    console.log = () => {};
    let exitCode;
    try {
      exitCode = await main(
        [
          "run",
          "--task",
          await writeTask(fixture.root),
          "--implement-from-main",
          "--no-writers",
          "--runner",
          "sandcastle",
          "--model",
          "gpt-6-luna",
          "--codex-home",
          fixture.codexHome,
          "--repo",
          fixture.source,
          "--state-dir",
          fixture.stateDirectory,
        ],
        dependencies,
      );
    } finally {
      console.log = log;
    }
    assert.equal(exitCode, 0);
    const repository = join(
      fixture.stateDirectory,
      "runtime",
      "phase-roots",
      "repository",
    );
    assert.deepEqual(
      seen,
      ["implementation", "checks", "review"].map((phase) => [
        phase,
        repository,
      ]),
    );
    const saved = fields(
      JSON.parse(
        await readFile(
          join(fixture.stateDirectory, "phase-roots.json"),
          "utf8",
        ),
      ),
      "saved run",
    );
    const runRepository = fields(saved.runRepository, "runRepository");
    assert.equal(runRepository.sourcePath, fixture.source);
    assert.equal(runRepository.startingCommit, fixture.head);
    assert.equal(runRepository.currentHead, head);
    // The source never saw the model's commit, and the hook gate verified the range where it lives.
    assert.throws(() =>
      git(fixture.source, "cat-file", "-e", `${head}^{commit}`),
    );
    assert.equal(fields(saved.hookBypass, "hookBypass").detected, false);
  }));

async function writeTask(root: string) {
  const path = join(root, "task.json");
  await writeFile(
    path,
    JSON.stringify({ id: "phase-roots", request: "Do it.", input: {} }),
  );
  return path;
}
