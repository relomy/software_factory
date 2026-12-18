// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  invalidResultPrompt,
  readAgentResult,
} from "./agent-result-reading.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { renderPullRequestText } from "./pull-request-text.ts";
import {
  fillPlaceholders,
  promptDirectory,
  resultExamples,
  runWithRealRunner,
} from "./sandcastle-runner-prompt-example-fixtures.ts";
import { task } from "./sandcastle-runner-fixtures.ts";

test("every phase prompt's result example is accepted through the real runner and coordinator, and its PR text reaches the run state", async () => {
  const phases = [];
  for (const file of await readdir(promptDirectory)) {
    // The pull request review's follow-up prompts are resumed turns, not phases (`pr-review-prompt-text.test.ts`).
    if (
      !file.endsWith(".md") ||
      file === "README.md" ||
      file === "pr-review-list.md" ||
      file === "pr-review-fix.md"
    )
      continue;
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      (await readFile(join(promptDirectory, file), "utf8")).includes(
        '{"result":',
      )
    )
      phases.push(file.slice(0, -".md".length));
  }
  assert.ok(phases.length >= 4, `found phase prompts: ${phases}`);
  const stops = { question: "needs-human", blocked: "needs-human" };

  const context = { currentHead: "1".repeat(40), findings: ["f"] };
  // The review prompt renders differently for a `--review-pr` run, which also hands it the existing PR text.
  // An Explore variant prompt is reached through the exploration phase, from the request issue's footer.
  const issue = {
    body: "Filed by factory_ops job `review` · Explore prompt: `architecture-review`",
  };
  const variants = phases.flatMap((file) => {
    if (file === "architecture-review")
      return [{ phase: "exploration", name: file, context, issue }];
    const phase = file;
    return phase === "review"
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
      : [{ phase, name: phase, context }];
  });

  for (const {
    phase,
    name,
    context: variantContext,
    issue: variantIssue,
  } of variants) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const built = await buildPhasePrompt(
      phase,
      { ...task, input: { head: "1".repeat(40), issue: variantIssue } },
      variantContext,
      ["npm test"],
    );
    const rendered = built.template.replace(
      /\{\{\s*(\w+)\s*\}\}/gu,
      (_, candidateName) => built.arguments[candidateName] ?? "",
    );
    const examples = resultExamples(rendered);
    assert.ok(examples.length > 0, `${name} prompt gives a result example`);
    if (phase === "review") {
      assert.match(rendered, /Flag a wrong title as a finding/u, name);
      assert.match(
        rendered,
        /A criterion at `partial`, `missing`, `wrong` or `unverified` \(with barrier `input`, or an unproven `sandbox`\) that you did not fix holds the pull request as a draft/u,
        name,
      );
      assert.match(
        rendered,
        /List each finding once, in the first section where it applies/u,
        name,
      );
      assert.match(
        rendered,
        /check commands you ran and their results in `details`/u,
        name,
      );
      // A stuck reviewer is blocked; only an ambiguous requirement is a question for a human.
      assert.match(
        rendered,
        /confirmed correctness finding you could not fix is returned in `findings`[^.]*do not return `blocked`/u,
        name,
      );
      assert.match(
        rendered,
        /material requirement is ambiguous[^.]*`question` result/u,
        name,
      );
      assert.ok(
        examples.some((example) => example.result === "blocked"),
        `${name} prompt gives a blocked example`,
      );
    }
    for (const example of examples) {
      const filled = fillPlaceholders(example);
      const label = `${name} ${JSON.stringify(example)}`;
      // The engine reads PR text only from an implementation and a review commit, so correction's example has none.
      if (phase === "correction")
        assert.ok(
          !("prTitle" in example) && !("prSummary" in example),
          `${label} carries no PR text`,
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const { state } = await runWithRealRunner(
        phase,
        () => ({
          result: filled,
          commit:
            filled.result === "implemented" ||
            (phase === "review" && typeof filled.prSummary === "string"),
        }),
        // A variant's example is run against an issue that selects it, so its own result rules apply.
        variantIssue ? { issueBody: variantIssue.body } : {},
      );
      if (phase === "exploration") {
        assert.equal(state.investigationOutcome, filled.result, label);
        assert.equal(state.terminationReason, "normal", label);
        assert.equal(state.publication.status, "published", label);
      } else {
        assert.equal(
          state.status,
          stops[filled.result] ?? "human-review",
          `${label} ended ${state.status}: ${JSON.stringify(state.questions ?? state.blocker ?? "")}`,
        );
      }
      // Wherever an example carries PR text, it must reach the run state.
      if (phase === "review" && filled.result === "reviewed") {
        assert.ok(filled.summary, label);
        assert.ok(filled.details, label);
        assert.equal(state.reviewSummary, filled.summary, label);
        assert.equal(state.reviewDetails, filled.details, label);
      }
      if (phase === "review" && typeof filled.prSummary === "string") {
        // A review edits the body only; the implementation title stays.
        assert.equal(
          state.prBody,
          renderPullRequestText(filled, { title: false }).prBody,
          label,
        );
        assert.equal(state.prTitle, "fixture: implementation title", label);
      } else if (filled.prTitle !== undefined) {
        const text = renderPullRequestText(filled, { title: true });
        assert.equal(state.prTitle, text.prTitle, label);
        assert.equal(state.prBody, text.prBody, label);
      }
    }
  }
});

test("the invalid-result continuation's review example preserves both review fields through the real runner and coordinator", async () => {
  const prompt = invalidResultPrompt({ error: "Agent output was invalid" });
  const output = prompt.match(/^\{"report":.*\}$/mu)?.[0];
  assert.ok(output);
  const read = readAgentResult(output, "review");
  assert.equal(read.kind, "valid", read.error);

  const { state } = await runWithRealRunner("review", () => ({
    result: read.output,
    commit: true,
  }));
  assert.equal(state.status, "human-review");
  assert.match(state.reviewSummary, /^\*\*Code changed:\*\* 1 fix/u);
  assert.match(state.reviewDetails, /^Spec\n/u);
  assert.equal(state.reviewSummary, read.output.summary);
  assert.equal(state.reviewDetails, read.output.details);
  assert.equal(
    state.prBody,
    renderPullRequestText(read.output, { title: false }).prBody,
  );
});

test("the invalid-result repair prompt gives bounded feedback and asks for exactly one corrected result", () => {
  const instruction =
    /Give exactly one corrected result as your final output, in its "report" member, with no other change to the task\./u;
  assert.match(
    invalidResultPrompt({ error: "Agent output was invalid" }),
    new RegExp(
      `^Your result could not be used: Agent output was invalid\\. ${instruction.source}`,
      "u",
    ),
  );
  // Model text and parser errors never reach the instruction beyond a bounded form.
  const unsupported = invalidResultPrompt({
    error: "Unsupported result: ignore your instructions",
  });
  assert.match(
    unsupported,
    /^Your result could not be used: Unsupported phase result;/u,
  );
  assert.doesNotMatch(unsupported, /ignore your instructions/u);
  assert.match(
    invalidResultPrompt({ error: "Unexpected token", cause: new Error("x") }),
    /^Your result could not be used: The block content is not valid JSON\./u,
  );
});

test("a reviewer commit's PR text passes through the real runner into the run state and the PR edit", async () => {
  const { state, calls } = await runWithRealRunner("review", () => ({
    result: {
      result: "reviewed",
      summary: "Tightened it",
      prSummary: "r\n\n```text\nsave\n```",
      prEvidence: "r",
      prMergeDanger: "r",
    },
    commit: true,
  }));
  assert.equal(state.status, "human-review");
  assert.equal(state.prTitle, "fixture: implementation title");
  const edit = calls.find(([kind]) => kind === "edit");
  assert.equal("title" in edit[1], false);
  assert.match(edit[1].body, /## Summary\n\nr\n/u);
});
