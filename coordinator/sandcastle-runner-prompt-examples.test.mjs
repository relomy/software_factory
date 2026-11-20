// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildPhasePrompt } from "./prompts.mjs";
import {
  fillPlaceholders,
  promptDirectory,
  resultExamples,
  runWithRealRunner,
} from "./sandcastle-runner-prompt-example-fixtures.mjs";
import { task } from "./sandcastle-runner-fixtures.mjs";

test("every phase prompt's result example is accepted through the real runner and coordinator, and its PR text reaches the run state", async () => {
  const phases = [];
  for (const file of await readdir(promptDirectory)) {
    if (!file.endsWith(".md") || file === "README.md") continue;
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      (await readFile(join(promptDirectory, file), "utf8")).includes(
        "<factory-result>"
      )
    )
      phases.push(file.slice(0, -".md".length));
  }
  assert.ok(phases.length >= 4, `found phase prompts: ${phases}`);
  const stops = { question: "needs-human" };

  const context = { currentHead: "1".repeat(40), findings: ["f"] };
  // The review prompt renders differently for a `--review-pr` run, which also hands it the existing PR text.
  const variants = phases.flatMap((phase) =>
    phase === "review"
      ? [
          { phase, name: phase, context },
          {
            phase,
            name: "review (--review-pr)",
            context: {
              ...context,
              reviewBase: "2".repeat(40),
              pullRequest: { title: "fix: existing", body: "Existing body." },
            },
          },
        ]
      : [{ phase, name: phase, context }]
  );

  for (const { phase, name, context: variantContext } of variants) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const built = await buildPhasePrompt(
      phase,
      { ...task, input: { head: "1".repeat(40) } },
      variantContext,
      ["npm test"]
    );
    const rendered = built.template.replace(
      /\{\{\s*(\w+)\s*\}\}/gu,
      (_, candidateName) => built.arguments[candidateName] ?? ""
    );
    const examples = resultExamples(rendered);
    assert.ok(examples.length > 0, `${name} prompt gives a result example`);
    for (const example of examples) {
      const filled = fillPlaceholders(
        example,
        undefined,
        built.arguments.prTemplate
      );
      const label = `${name} ${JSON.stringify(example)}`;
      // The engine reads PR text only from an implementation and a review commit, so correction's example has none.
      if (phase === "correction")
        assert.ok(
          !("prTitle" in example) && !("prBody" in example),
          `${label} carries no PR text`
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const { state } = await runWithRealRunner(phase, () => ({
        result: filled,
        commit:
          filled.result === "implemented" ||
          (phase === "review" && filled.prBody !== undefined),
      }));
      if (phase === "exploration") {
        assert.equal(state.investigationOutcome, filled.result, label);
        assert.equal(state.terminationReason, "normal", label);
        assert.equal(state.publication.status, "published", label);
      } else {
        assert.equal(
          state.status,
          stops[filled.result] ?? "human-review",
          `${label} ended ${state.status}: ${JSON.stringify(state.questions ?? state.blocker ?? "")}`
        );
      }
      // Wherever an example carries PR text, it must reach the run state.
      if (phase === "review" && filled.prBody !== undefined) {
        // A review edits the body only; the implementation title stays.
        assert.equal(state.prBody, filled.prBody, label);
        assert.equal(state.prTitle, "fixture: implementation title", label);
      } else if (filled.prTitle !== undefined) {
        assert.equal(state.prTitle, filled.prTitle, label);
        assert.equal(state.prBody, filled.prBody, label);
      }
    }
  }
});

test("a reviewer commit's PR text passes through the real runner into the run state and the PR edit", async () => {
  const { state, calls } = await runWithRealRunner("review", () => ({
    result: {
      result: "reviewed",
      summary: "Tightened it",
      prBody: "## Summary\nr\n## Evidence\nr\n## Merge Danger\nr",
    },
    commit: true,
  }));
  assert.equal(state.status, "human-review");
  assert.equal(state.prTitle, "fixture: implementation title");
  const edit = calls.find(([kind]) => kind === "edit");
  assert.equal("title" in edit[1], false);
  assert.match(edit[1].body, /## Summary\nr\n/u);
});
