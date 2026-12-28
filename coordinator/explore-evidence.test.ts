// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  readFile,
  writeFile,
  stat,
  rm,
  symlink,
  mkdir,
  chmod,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { buildPhasePrompt } from "./prompts-fixture.ts";
import {
  exploreFixture,
  type ExploreFixture,
  type PhaseContext,
} from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

const firstComment = (f: ExploreFixture) => {
  const comment = f.published[0];
  assert.ok(comment !== undefined);
  return comment;
};

const repositoryPath = (f: ExploreFixture) => {
  const path = f.args[2];
  assert.ok(path !== undefined);
  return path;
};

const readRecord = async (path: string) => {
  const record = readJson(await readFile(path, "utf8"));
  assert.ok(isRecord(record));
  return record;
};

const experiment = {
  name: "Allow empty input",
  condition: "Temporary parser guard removal, then reverted",
  commands: "node --test parser.test.mjs",
  changes: "- if (!input) throw new Error('empty');\n+ // experimental removal",
  expected: "Empty input accepted",
  observed: "Empty input accepted; validation regression confirmed",
  artifacts: ["guard.patch", "test.log"],
};

test("Explore retains reverted experimental changes and artifacts with distinct baseline observations", async (t) => {
  const f = await exploreFixture(t);
  let evidenceDirectory!: string;
  f.dependencies.createPhaseRunner = async (options) => ({
    async run(_phase: unknown, context: PhaseContext) {
      evidenceDirectory = context.evidenceDirectory;
      assert.equal(typeof evidenceDirectory, "string");
      assert.ok(options.repositoryPath !== undefined);
      const experimentalFile = join(options.repositoryPath, "parser.mjs");
      await writeFile(experimentalFile, "// experimental removal\n");
      await writeFile(
        join(evidenceDirectory, "guard.patch"),
        experiment.changes,
      );
      await writeFile(join(evidenceDirectory, "test.log"), experiment.observed);
      await rm(experimentalFile);
      return { ...report, experiments: [experiment] };
    },
    async close({ discard }: { discard?: boolean }) {
      assert.equal(discard, false);
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  const state = await f.saved();
  const record = await readRecord(state.experimentalEvidence);
  assert.equal(record.startingCommit, f.head);
  assert.deepEqual(record.experiments, [experiment]);
  assert.match(firstComment(f), /Baseline.*observations/s);
  assert.match(firstComment(f), /expected rejection; observed rejection/);
  assert.match(
    firstComment(f),
    /Temporary parser guard removal, then reverted/,
  );
  assert.match(firstComment(f), /validation regression confirmed/);
  assert.match(firstComment(f), /experimental removal/);
  assert.match(firstComment(f), /disposable.*not a delivered fix/);
  assert.equal(
    await readFile(join(evidenceDirectory, "guard.patch"), "utf8"),
    experiment.changes,
  );
  assert.equal(
    (await stat(join(evidenceDirectory, "test.log"))).mode & 0o777,
    0o600,
  );
  await assert.rejects(readFile(join(repositoryPath(f), "parser.mjs")), {
    code: "ENOENT",
  });
});

test("missing material artifacts and investigator disclosures qualify the published conclusion and retained record", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return {
        ...report,
        experiments: [experiment],
        missingEvidence:
          "Original failing service output was unavailable; production cause remains unproven.",
        conclusion:
          "Guard removal explains local behavior with moderate confidence.",
      };
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.match(
    firstComment(f),
    /Missing or unavailable material artifacts: guard.patch, test.log/,
  );
  assert.match(
    firstComment(f),
    /Evidence qualification:.*production cause remains unproven/s,
  );
  const record = await readRecord((await f.saved()).experimentalEvidence);
  assert.deepEqual(record.unavailableArtifacts, ["guard.patch", "test.log"]);
});

test("Explore rejects reports that omit baseline, experiment conditions or material evidence limitations", async (t) => {
  for (const field of [
    "baseline",
    "experiments",
    "missingEvidence",
    "observed",
    "artifacts",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(field, async (subtest) => {
      const f = await exploreFixture(subtest);
      const output: Record<string, unknown> & {
        experiments: [Record<string, unknown>];
      } = { ...report, experiments: [{ ...experiment }] };
      if (["observed", "artifacts"].includes(field))
        delete output.experiments[0][field];
      else delete output[field];
      f.dependencies.createPhaseRunner = async () => ({
        run: async () => output,
      });
      assert.equal(await main(f.args, f.dependencies), 1);
      assert.equal(f.published.length, 0);
      assert.equal((await f.saved()).terminationReason, "execution-failure");
    });
  }
});

test("production exploration instructions preserve material evidence before reverting and before milestone drafts", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async (_options, task) => ({
    async run(_phase: unknown, context: PhaseContext) {
      const built = await buildPhasePrompt("exploration", task, context, []);
      assert.equal(
        built.arguments.evidenceDirectory,
        context.evidenceDirectory,
      );
      assert.match(built.template, /before reverting/);
      assert.match(built.template, /baseline:.*commands.*expected.*observed/);
      assert.match(built.template, /experiments:.*array/);
      assert.match(built.template, /missingEvidence:/);
      assert.match(built.template, /relative.*artifact paths/);
      return report;
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
});

test("deadline retains the usable experiment draft and artifacts through disposal and saved publication retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase: unknown, context: PhaseContext) {
      await writeFile(
        join(context.evidenceDirectory, "guard.patch"),
        experiment.changes,
      );
      await writeFile(
        join(context.evidenceDirectory, "test.log"),
        experiment.observed,
      );
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify({ ...report, experiments: [experiment] }),
      );
      await writeFile(
        join(context.draftDirectory, "0002.json"),
        JSON.stringify({
          ...report,
          experiments: [{ name: "Incomplete evidence" }],
        }),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const publish = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("Offline");
  };
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  const state = await f.saved();
  assert.match(state.latestDraft, /0001.json/);
  assert.equal(state.publication.status, "failed");
  assert.match(
    state.report,
    /\*\*Outcome:\*\* ⏱ Timed out[^]*Verdict: none \(partial\)/,
  );
  assert.match(state.report, /experimental removal/);
  assert.deepEqual((await readRecord(state.experimentalEvidence)).experiments, [
    experiment,
  ]);
  assert.equal(
    await readFile(join(state.evidenceDirectory, "test.log"), "utf8"),
    experiment.observed,
  );
  f.dependencies.createPhaseRunner = async () => {
    assert.fail("retry must not investigate");
  };
  f.github.createComment = publish;
  assert.equal(
    await main(
      ["explore", "publish", ...f.args.slice(1), "--run-id", state.runId],
      f.dependencies,
    ),
    1,
  );
  assert.equal(firstComment(f), state.report);
});

test("artifact references outside retained evidence and symlinks are disclosed without importing their contents", async (t) => {
  const f = await exploreFixture(t);
  const outside = join(repositoryPath(f), "outside.log");
  await writeFile(outside, "unrelated private contents");
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase: unknown, context: PhaseContext) {
      await symlink(outside, join(context.evidenceDirectory, "linked.log"));
      return {
        ...report,
        experiments: [
          {
            ...experiment,
            artifacts: [outside, "../outside.log", "linked.log"],
          },
        ],
      };
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.match(
    firstComment(f),
    /Missing or unavailable material artifacts:.*linked.log/,
  );
  assert.doesNotMatch(firstComment(f), /unrelated private contents/);
});

test("a replaced evidence directory cannot change permissions outside the retained evidence tree", async (t) => {
  const f = await exploreFixture(t);
  const outside = join(repositoryPath(f), "outside");
  await mkdir(outside, { mode: 0o755 });
  await writeFile(join(outside, "test.log"), "outside evidence", {
    mode: 0o644,
  });
  // Creation modes are filtered by umask; keep this guard sensitive to chmod.
  await chmod(join(outside, "test.log"), 0o644);
  assert.equal((await stat(join(outside, "test.log"))).mode & 0o777, 0o644);
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase: unknown, context: PhaseContext) {
      await rm(context.evidenceDirectory, { recursive: true });
      await symlink(outside, context.evidenceDirectory);
      return { ...report, experiments: [experiment] };
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.match(
    firstComment(f),
    /Missing or unavailable material artifacts: guard.patch, test.log/,
  );
  assert.equal((await stat(join(outside, "test.log"))).mode & 0o777, 0o644);
});
