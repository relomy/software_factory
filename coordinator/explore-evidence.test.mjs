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
import { buildPhasePrompt } from "./prompts.ts";
import { exploreFixture, report } from "./fixtures/explore.mjs";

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
  let evidenceDirectory;
  f.dependencies.createPhaseRunner = async (options) => ({
    async run(_phase, context) {
      evidenceDirectory = context.evidenceDirectory;
      assert.equal(typeof evidenceDirectory, "string");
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
    async close({ discard }) {
      assert.equal(discard, false);
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  const state = await f.saved();
  const record = JSON.parse(await readFile(state.experimentalEvidence, "utf8"));
  assert.equal(record.startingCommit, f.head);
  assert.deepEqual(record.experiments, [experiment]);
  assert.match(f.published[0], /Baseline.*observations/s);
  assert.match(f.published[0], /expected rejection; observed rejection/);
  assert.match(f.published[0], /Temporary parser guard removal, then reverted/);
  assert.match(f.published[0], /validation regression confirmed/);
  assert.match(f.published[0], /experimental removal/);
  assert.match(f.published[0], /disposable.*not a delivered fix/);
  assert.equal(
    await readFile(join(evidenceDirectory, "guard.patch"), "utf8"),
    experiment.changes,
  );
  assert.equal(
    (await stat(join(evidenceDirectory, "test.log"))).mode & 0o777,
    0o600,
  );
  await assert.rejects(readFile(join(f.args[2], "parser.mjs")), {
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
    f.published[0],
    /Missing or unavailable material artifacts: guard.patch, test.log/,
  );
  assert.match(
    f.published[0],
    /Evidence qualification:.*production cause remains unproven/s,
  );
  const record = JSON.parse(
    await readFile((await f.saved()).experimentalEvidence, "utf8"),
  );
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
      const output = { ...report, experiments: [{ ...experiment }] };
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
    async run(_phase, context) {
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
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context) {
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
  assert.deepEqual(
    JSON.parse(await readFile(state.experimentalEvidence, "utf8")).experiments,
    [experiment],
  );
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
  assert.equal(f.published[0], state.report);
});

test("artifact references outside retained evidence and symlinks are disclosed without importing their contents", async (t) => {
  const f = await exploreFixture(t);
  const outside = join(f.args[2], "outside.log");
  await writeFile(outside, "unrelated private contents");
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context) {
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
    f.published[0],
    /Missing or unavailable material artifacts:.*linked.log/,
  );
  assert.doesNotMatch(f.published[0], /unrelated private contents/);
});

test("a replaced evidence directory cannot change permissions outside the retained evidence tree", async (t) => {
  const f = await exploreFixture(t);
  const outside = join(f.args[2], "outside");
  await mkdir(outside, { mode: 0o755 });
  await writeFile(join(outside, "test.log"), "outside evidence", {
    mode: 0o644,
  });
  // Creation modes are filtered by umask; keep this guard sensitive to chmod.
  await chmod(join(outside, "test.log"), 0o644);
  assert.equal((await stat(join(outside, "test.log"))).mode & 0o777, 0o644);
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context) {
      await rm(context.evidenceDirectory, { recursive: true });
      await symlink(outside, context.evidenceDirectory);
      return { ...report, experiments: [experiment] };
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.match(
    f.published[0],
    /Missing or unavailable material artifacts: guard.patch, test.log/,
  );
  assert.equal((await stat(join(outside, "test.log"))).mode & 0o777, 0o644);
});
