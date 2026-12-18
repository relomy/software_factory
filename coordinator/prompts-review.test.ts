// The review prompt's stages, in both review modes: correctness apart from standards, red tests, listed
// findings and cited standards.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";

// Review stages as `[number, name, body]`, read from the rendered template's numbered `**NAME: ...**` items.
function reviewStages(template: string): [number, string, string][] {
  const process = template
    .split("# REVIEW PROCESS")[1]
    ?.split("# EXECUTION")[0];
  assert.ok(process !== undefined, "the review process section");
  const heads = [...process.matchAll(/^(\d+)\. \*\*([A-Z ]+?)(?::|\*\*)/gmu)];
  return heads.map((head, index) => {
    const name = head[2];
    assert.ok(name !== undefined, "a stage name");
    return [
      Number(head[1]),
      name,
      process.slice(head.index, heads[index + 1]?.index ?? process.length),
    ];
  });
}

// The text of each stage by name. Every stage the tests read must be there: a missing one fails here, where the
// original read it as undefined and failed at the first assertion on it.
function stageBodies(stages: [number, string, string][]) {
  const texts = new Map(stages.map(([, name, text]) => [name, text]));
  const stage = (name: string) => {
    const text = texts.get(name);
    assert.ok(text !== undefined, `the ${name} stage`);
    return text;
  };
  return {
    SPEC: stage("SPEC"),
    CORRECTNESS: stage("CORRECTNESS"),
    STANDARDS: stage("STANDARDS"),
    "FIX AND VERIFY": stage("FIX AND VERIFY"),
  };
}

test("review prompt keeps correctness apart from standards, in both review modes", async () => {
  const modes = {
    run: context,
    "--review-pr": {
      ...context,
      reviewBase: "4".repeat(40),
      pullRequest: { title: "feat: existing", body: "Existing body" },
    },
  };
  for (const [mode, modeContext] of Object.entries(modes)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template } = await buildPhasePrompt(
      "review",
      task,
      modeContext,
      [],
    );
    const stages = reviewStages(template);
    assert.deepEqual(
      stages.map(([number, name]) => `${number} ${name}`),
      ["1 SPEC", "2 CORRECTNESS", "3 STANDARDS", "4 FIX AND VERIFY"],
      mode,
    );
    const body = stageBodies(stages);
    for (const bullet of [
      /edge cases, error handling/u,
      /injection vulnerabilities, credential leaks/u,
      /new or changed behavior has tests/u,
    ]) {
      assert.match(body.CORRECTNESS, bullet, mode);
      assert.doesNotMatch(body.STANDARDS, bullet, mode);
    }
    for (const file of [
      "CODING_STANDARDS.md",
      "AGENTS.md",
      "CLAUDE.md",
      "GLOSSARY",
      "ADRs",
    ]) {
      assert.ok(body.STANDARDS.includes(file), `${mode}: ${file}`);
    }
    // The smell list lives in the standards review's prompt (ADR 0020), once; the review acts on its answer.
    assert.match(body.STANDARDS, /each breach/iu, mode);
    assert.match(body.STANDARDS, /check it against the code/iu, mode);
    assert.match(
      body.STANDARDS,
      /marked \*\*fix\*\*, and those marked \*\*leave\*\*/u,
      mode,
    );
    assert.doesNotMatch(
      template,
      /Mysterious Name|Shotgun Surgery|Divergent Change/u,
      mode,
    );
    for (const heading of ["Spec", "Correctness", "Standards"]) {
      assert.ok(template.includes(`\`${heading}\``), `${mode}: ${heading}`);
      assert.match(template, new RegExp(`^- ${heading}: `, "mu"), mode);
    }
    assert.match(template, /stages 1 to 3 only read/iu, mode);
    assert.match(template, /Fix each finding from stages 1 to 3/u, mode);
  }
});

test("review prompt asks for red tests, listed findings and cited standards, in both review modes", async () => {
  const modes = {
    run: context,
    "--review-pr": {
      ...context,
      reviewBase: "4".repeat(40),
      pullRequest: { title: "feat: existing", body: "Existing body" },
    },
  };
  for (const [mode, modeContext] of Object.entries(modes)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template } = await buildPhasePrompt(
      "review",
      task,
      modeContext,
      [],
    );
    const stages = reviewStages(template);
    const body = stageBodies(stages);
    const process = template
      .split("# REVIEW PROCESS")[1]
      ?.split("# EXECUTION")[0];
    assert.ok(process !== undefined);
    const preamble = process.slice(0, process.indexOf("1. **SPEC"));

    // A test is evidence only once seen failing without the change.
    assert.match(body.SPEC, /`red`/u, mode);
    assert.match(body.SPEC, /revert or mutate the code under test/u, mode);
    assert.match(body.SPEC, /run the test, then restore/u, mode);
    assert.match(body.SPEC, /`tested`[^\n]*`red`/u, mode);
    assert.match(
      body.SPEC,
      /passes on the base[^\n]*finding, not evidence/u,
      mode,
    );
    for (const name of [
      "CORRECTNESS",
      "STANDARDS",
    ] satisfies (keyof typeof body)[]) {
      assert.doesNotMatch(body[name], /`red`/u, `${mode}: ${name}`);
    }

    // Every stage lists its findings with file:line, or "none" plus what was checked.
    assert.match(preamble, /End every stage/u, mode);
    assert.match(preamble, /`file:line`/u, mode);
    assert.match(preamble, /"none" and what you checked/u, mode);
    assert.match(preamble, /whether or not stage 4 fixes it/u, mode);
    // One finding bar, stated once in the preamble, covers stages 1 to 3.
    assert.match(preamble, /Finding bar \(stages 1 to 3\)/u, mode);
    assert.match(
      preamble,
      /behavior defect names the input or state and the wrong result/u,
      mode,
    );
    assert.match(
      preamble,
      /missing test names the behavior left untested/u,
      mode,
    );
    assert.match(
      preamble,
      /standards finding cites the rule's file and line/u,
      mode,
    );
    assert.match(preamble, /need no wrong runtime result/u, mode);
    assert.match(
      preamble,
      /unsure whether something is a real problem, run something that settles it[\s\S]*?List a doubt in `details` only when[^.]*do not change code/u,
      mode,
    );
    for (const name of [
      "SPEC",
      "CORRECTNESS",
      "STANDARDS",
      "FIX AND VERIFY",
    ] satisfies (keyof typeof body)[]) {
      assert.doesNotMatch(body[name], /Finding bar/u, `${mode}: ${name}`);
    }
    // Only trace rows are filtered; other correctness findings still count.
    assert.doesNotMatch(preamble, /mishandles/u, mode);
    assert.match(
      body.CORRECTNESS,
      /Of the trace rows, only `mishandles` rows become findings/u,
      mode,
    );
    assert.match(
      body.CORRECTNESS,
      /edge-case, error-handling, security and missing-test findings above still count/u,
      mode,
    );
    // An empty trace uses the same "none" form as every stage.
    assert.match(
      body.CORRECTNESS,
      /If no value's meaning changes, write "none" and what you checked/u,
      mode,
    );
    assert.doesNotMatch(body.CORRECTNESS, /empty trace table/u, mode);
    // A confirmed defect left unresolved is returned as a required, unresolved finding in a `reviewed` result, never
    // through `blocked`; doubt goes to `details`.
    assert.match(
      template,
      /confirmed correctness finding you could not fix is returned in `findings` as `required` and `unresolved`[^.]*do not return `blocked`/u,
      mode,
    );
    assert.match(body.CORRECTNESS, /Trace changed values/u, mode);
    assert.match(
      body.CORRECTNESS,
      /search the whole repository \(not only the diff\)/u,
      mode,
    );
    assert.match(
      body.CORRECTNESS,
      /columns `value`, `reader`, and `status`/u,
      mode,
    );
    assert.match(
      body.CORRECTNESS,
      /`handles it`[^\n]*`unaffected`[^\n]*`mishandles`/u,
      mode,
    );
    assert.match(
      template,
      /\| value \| reader \| status \|[\s\S]*?\| empty slate \| stale-warning check \| handles it/u,
      mode,
    );
    assert.match(body["FIX AND VERIFY"], /stays listed/u, mode);
    assert.match(
      template,
      /List each finding once, with `file:line`, as fixed [^\n]*declined [^\n]*or unresolved/u,
      mode,
    );

    // Unattended: the reviewer must not stop at an interim message.
    assert.match(
      preamble,
      /You are running unattended; no one will reply\. Continue through every stage in this session and finish with your result as your final output\./u,
      mode,
    );

    // A STANDARDS finding is a breach the standards review reported, with its rule cited.
    assert.match(body.STANDARDS, /cite the rule's file and line/u, mode);
    assert.match(body.STANDARDS, /Take each breach/u, mode);
  }
});

test("review prompt closes a material inferred criterion instead of noting it, in both review modes", async () => {
  for (const modeContext of [
    context,
    {
      ...context,
      reviewBase: "4".repeat(40),
      pullRequest: { title: "feat: existing", body: "Existing body" },
    },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    const { template } = await buildPhasePrompt(
      "review",
      task,
      modeContext,
      [],
    );
    const body = stageBodies(reviewStages(template));
    // Known-untested is a missing-test finding, not doubt.
    assert.match(
      body.SPEC,
      /material criterion[^.]*`inferred`[^.]*missing-test finding/u,
    );
    assert.match(template, /known to be untested[^.]*not uncertain/u);
    // Stage 4 closes it with a test seen failing, or names the barrier.
    assert.match(
      body["FIX AND VERIFY"],
      /through the module's interface[^.]*fail[^.]*without the change/u,
    );
    assert.match(body["FIX AND VERIFY"], /names the specific barrier/u);
    // The note-only exit is gone for known-untested behavior; doubt keeps it.
    assert.doesNotMatch(template, /no red test exercises the boundary/u);
    assert.doesNotMatch(
      template,
      /including any material criterion marked `inferred`/u,
    );
    assert.match(template, /A bare "no test covers this" does not qualify/u);
    assert.match(
      template,
      /unsure whether something is a real problem, run something that settles it[\s\S]*?in `details`/u,
    );
  }
});

test("the review prompt names redRun as its own bullet, checked against the command record, and the test-file read check", async () => {
  const { template } = await buildPhasePrompt("review", task, context, []);
  const bullet = template
    .split("\n")
    .find((line) => line.startsWith("- `redRun`"));
  assert.ok(bullet !== undefined, "a redRun bullet");
  assert.match(bullet, /"command","exitCode","reverted"/u);
  assert.match(
    bullet,
    /checks `redRun` against its own record of your commands/u,
  );
  assert.match(bullet, /`null` for every other level/u);
  assert.match(
    bullet,
    /bare, the same both times, without pipes or chained commands, because a pipeline reports the last command's exit code/u,
  );
  assert.match(
    template,
    /Read the full diff, test files included:[^\n]*The coordinator checks that you read the test files\./u,
  );
});

test("the review prompt corrects a wrong body claim in the three fields whether or not the branch changed", async () => {
  const { template } = await buildPhasePrompt("review", task, context, []);
  assert.match(
    template,
    /A wrong claim in the PR body is corrected in `prSummary`, `prEvidence` and `prMergeDanger` whether or not the branch changed/u,
  );
  assert.match(template, /`audit\.claims` as `refuted`/u);
  // The three fields replace the whole body, so a correction must carry the rest over.
  assert.match(
    template,
    /copy every correct part over unchanged, pasted test output included/u,
  );
  // The model is never told who owns the pull request; the coordinator adds that note itself.
  assert.doesNotMatch(template, /does not own the pull request/u);
  assert.doesNotMatch(template, /in your reviewer commit's `prSummary`/u);
  assert.doesNotMatch(template, /If your review commit changes the branch/u);
  assert.doesNotMatch(
    template,
    /and, if the review commit changes the branch, gives/u,
  );
});

test("the review prompt tells the reviewer when to use unverified and which barrier to name", async () => {
  const { template } = await buildPhasePrompt("review", task, context, []);
  assert.ok(
    template.includes(
      "If your reason says you did not or could not run or reach something, use `unverified`, not `partial`.",
    ),
  );
  assert.ok(
    template.includes(
      "Use `partial` only when the code, the tests or the pull request body fall short of the criterion.",
    ),
  );
  assert.ok(
    template.includes(
      "`unverified` needs a `barrier`: `sandbox` (you could not run or reach it from this sandbox; name the command in `command`, and prove the attempt with a `couldNotRun` row, or a failed `commandsRun` row, whose `command` is the same command and whose `error` (for `commandsRun`, `output`) says what blocked it: permission denied, command not found, a missing tool or credential, no network, DNS or connection, or the sandbox. A test that ran and failed is not a block: fix it or return it as a finding), `human-step` (the issue assigns it to a person, or it can only happen after merge) or `input` (a source or data the issue names was unreadable). `input` holds the pull request, and so does a `sandbox` row without that proof.",
    ),
  );
  assert.ok(
    template.includes(
      "The `error` must say what blocked the command, and the `command` must be the same command a criterion's `command` names, or its row proves nothing.",
    ),
  );
});

test("the review prompt asks for the pull request text after any reviewer commit, as the coordinator requires", async () => {
  const { template } = await buildPhasePrompt("review", task, context, []);
  assert.match(
    template,
    /when you committed a change or when a claim in the body is wrong/u,
  );
  assert.doesNotMatch(template, /you may omit all three/u);
});

test("the standards review looks for what the dropped simplification stage covered, and the review prompt has no such stage", async () => {
  const standards = await readFile(
    new URL("./prompts/standards-review.md", import.meta.url),
    "utf8",
  );
  assert.match(standards, /\*\*Tangled Flow\*\*[^\n]*nested ternaries/u);
  assert.match(
    standards,
    /\*\*Redundant Code\*\*[^\n]*no effect[^\n]*comment/u,
  );
  const { template } = await buildPhasePrompt("review", task, context, []);
  assert.doesNotMatch(template, /SIMPLIFICATION/u);
});
