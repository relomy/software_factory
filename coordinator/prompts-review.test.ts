// The review prompt's stages, in both review modes: correctness apart from standards, red tests, listed
// findings and cited standards.
import assert from "node:assert/strict";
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
    SIMPLIFICATION: stage("SIMPLIFICATION"),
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
      [
        "1 SPEC",
        "2 CORRECTNESS",
        "3 STANDARDS",
        "4 SIMPLIFICATION",
        "5 FIX AND VERIFY",
      ],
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
    assert.match(body.STANDARDS, /code smells?/iu, mode);
    assert.match(body.STANDARDS, /judg(?:e)?ment calls?/iu, mode);
    assert.match(body.STANDARDS, /repository's own rules/iu, mode);
    for (const smell of [
      "Mysterious Name",
      "Duplicated Code",
      "Feature Envy",
      "Data Clumps",
      "Primitive Obsession",
      "Repeated Switches",
      "Speculative Generality",
      "Middle Man",
      "Shotgun Surgery",
      "Divergent Change",
    ]) {
      assert.ok(body.STANDARDS.includes(smell), `${mode}: ${smell}`);
    }
    for (const heading of [
      "Spec",
      "Correctness",
      "Standards",
      "Simplification",
    ]) {
      assert.ok(template.includes(`\`${heading}\``), `${mode}: ${heading}`);
      assert.match(template, new RegExp(`^- ${heading}: `, "mu"), mode);
    }
    assert.match(template, /stages 1 to 4 only read/iu, mode);
    assert.match(template, /Fix each finding from stages 1 to 4/u, mode);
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
      "SIMPLIFICATION",
    ] satisfies (keyof typeof body)[]) {
      assert.doesNotMatch(body[name], /`red`/u, `${mode}: ${name}`);
    }

    // Every stage lists its findings with file:line, or "none" plus what was checked.
    assert.match(preamble, /End every stage/u, mode);
    assert.match(preamble, /`file:line`/u, mode);
    assert.match(preamble, /"none" and what you checked/u, mode);
    assert.match(preamble, /whether or not stage 5 fixes it/u, mode);
    // One finding bar, stated once in the preamble, covers stages 1 to 4.
    assert.match(preamble, /Finding bar \(stages 1 to 4\)/u, mode);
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
    assert.match(
      preamble,
      /simplification shows the concrete simpler code/u,
      mode,
    );
    assert.match(preamble, /need no wrong runtime result/u, mode);
    assert.match(
      preamble,
      /unsure whether something is a problem and a probe is cheap[^.]*probe it and record the probe in `audit\.risks`/u,
      mode,
    );
    for (const name of [
      "SPEC",
      "CORRECTNESS",
      "STANDARDS",
      "SIMPLIFICATION",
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
    assert.match(
      template,
      /A risk you are unsure of is probed or listed as an unresolved `optional` finding/u,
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
      /Under each section, list every finding with `file:line`[^\n]*whether or not it was fixed/u,
      mode,
    );

    // Unattended: the reviewer must not stop at an interim message.
    assert.match(
      preamble,
      /You are running unattended; no one will reply\. Continue through every stage in this session and finish with your result as your final output\./u,
      mode,
    );

    // A STANDARDS finding cites the repository rule or names the smell.
    assert.match(body.STANDARDS, /cite the rule's file and line/u, mode);
    assert.match(body.STANDARDS, /name the smell from the baseline/u, mode);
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
    // Stage 5 closes it with a test seen failing, or names the barrier.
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
    assert.doesNotMatch(template, /it is not a finding: mention it/u);
    assert.doesNotMatch(template, /A problem you are unsure is real is not/u);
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

test("the review prompt probes uncertain risks and names the audit lists", async () => {
  const { template } = await buildPhasePrompt("review", task, context, []);
  const report = template.split("# REPORT")[1];
  assert.ok(report !== undefined, "the REPORT section");
  assert.match(
    template,
    /unsure whether something is a problem[^.]*probe[^.]*`audit\.risks`/u,
  );
  assert.match(template, /probe that shows the problem makes it a finding/u);
  assert.match(
    template,
    /cannot be probed[^.]*changes no code[^.]*unresolved `optional` finding[^.]*barrier/u,
  );
  assert.match(
    template,
    /reports no defect lists, in `audit\.risks`, each risk it considered \(at most 10\) and the probe that ruled it out/u,
  );
  for (const field of [
    "commandsRun",
    "red",
    "claims",
    "risks",
    "defects",
    "couldNotRun",
  ]) {
    const line = report
      .split("\n")
      .find((row) => row.startsWith(`- \`audit.${field}\``));
    assert.ok(line !== undefined, `an audit.${field} line in REPORT`);
  }
  assert.match(
    template,
    /`audit\.claims`[^.]*each factual claim in the pull request body[^.]*stale name[^.]*command or search/u,
  );
  assert.match(
    template,
    /`audit\.couldNotRun`[^.]*command and its exact error\. The criterion[^.]*`inferred` only with a `reason` quoting that row/u,
  );
  assert.match(
    template,
    /needs no human decision is fixed[^.]*command you ran proves the fix[^.]*reason no command could prove it/u,
  );
  assert.match(
    template,
    /At most 5 probe commands beyond[^.]*configured checks[^.]*idle limit/u,
  );
  assert.match(
    template,
    /inspects the host[^.]*one read-only run[^.]*real layout[^.]*`audit\.couldNotRun` row/u,
  );
  assert.match(
    template,
    /`audit\.commandsRun`, `audit\.red`, `audit\.claims` and `audit\.risks` hold at most 10 rows each/u,
  );
  assert.match(
    template,
    /`audit\.claims`[^\n]*`verdict` \(`verified`, `refuted` or `unverifiable`\)/u,
  );
});
