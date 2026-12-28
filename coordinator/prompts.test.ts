// Phase prompts: template files, verbatim arguments and phase guidance, and the prompt evidence kept for a turn.
// The implement run's review turns are in sandcastle-runner-implement-review.test.ts and pr-review-prompt-text.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import {
  buildPhasePrompt,
  capturePromptEvidence,
  context,
  task,
} from "./prompts-fixture.ts";
import {
  FACTORY_CLOSING_SENTENCE,
  buildStandardsReviewPrompt,
  factoryPrTemplate,
  prReviewFollowUp,
} from "./prompts.ts";
import { MAX_CHECKS, MAX_CHECK_TEXT, MAX_KEY_POINTS } from "./result-shape.ts";
import { text as stringAt } from "./shape-parsers.ts";

test("each phase maps to its native template file and passes verbatim args", async () => {
  for (const phase of ["implementation", "correction", "review"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const built = await buildPhasePrompt(phase, task, context, ["npm test"]);
    assert.ok(isAbsolute(built.promptFile), phase);
    assert.ok(built.template.length > 0, phase);
    assert.equal(built.arguments.request, task.request);
    assert.doesNotMatch(
      built.template,
      /!`/u,
      "templates must not contain shell blocks",
    );
    // Every placeholder has an argument and every argument is referenced.
    const keys = new Set(
      [...built.template.matchAll(/\{\{\s*(\w+)\s*\}\}/gu)].map((m) => m[1]),
    );
    assert.deepEqual(new Set(Object.keys(built.arguments)), keys, phase);
  }
});

test("only the review phase compares against the review base; other phases keep the starting commit", async () => {
  const reviewContext = {
    ...context,
    startingCommit: "3".repeat(40),
    reviewBase: "4".repeat(40),
  };
  const review = await buildPhasePrompt("review", task, reviewContext, []);
  assert.equal(review.followUp?.baseCommit, "4".repeat(40));
  const correction = await buildPhasePrompt(
    "correction",
    task,
    reviewContext,
    [],
  );
  assert.equal(correction.arguments.baseCommit, "3".repeat(40));
  const withoutBase = await buildPhasePrompt(
    "review",
    task,
    { ...reviewContext, reviewBase: undefined },
    [],
  );
  assert.equal(withoutBase.followUp?.baseCommit, "3".repeat(40));
});

test("the review's check prompt receives the existing pull request text, and its fix prompt the template", async () => {
  const existing = {
    title: "feat: existing",
    body: "Existing body and footer",
  };
  const built = await buildPhasePrompt(
    "review",
    task,
    { ...context, pullRequest: existing },
    [],
  );
  // The list prompt holds the issue alone; the description reaches the follow-up turns.
  assert.equal(built.arguments.currentPrTitle, undefined);
  assert.equal(built.followUp?.currentPrTitle, existing.title);
  assert.equal(built.followUp?.currentPrBody, existing.body);
  const check = await prReviewFollowUp("implement-review-check", {
    values: built.followUp,
  });
  assert.match(check, /feat: existing\n\nExisting body and footer/u);
  const fix = await prReviewFollowUp("implement-review-fix", {
    values: built.followUp,
  });
  assert.match(fix, /the coordinator adds the headings, the footer/u);
  assert.doesNotMatch(fix, /prTitle/u);
  assert.match(fix, /The title is not yours to change/u);
});

test("prompt arguments carry no digest or coordinator identity", async () => {
  const built = await buildPhasePrompt("implementation", task, context, [
    "npm test",
  ]);
  assert.deepEqual(
    Object.keys(built.arguments).filter((key) =>
      /digest|coordinator/iu.test(key),
    ),
    [],
  );
  const correction = await buildPhasePrompt("correction", task, context, [
    "npm test",
  ]);
  assert.equal(correction.arguments.findings, "- fix {{request}}");
  assert.equal(correction.arguments.checks, "- npm test");
});

test("issue comments reach the prompt unchanged", async () => {
  const built = await buildPhasePrompt("implementation", task, context, []);
  assert.equal(built.arguments.discussion, "- !literal shell sample");
});

test("implementation prompt follows the target repo's commit conventions without a forced prefix", async () => {
  const { template } = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.doesNotMatch(template, /RALPH:/u);
  assert.match(template, /repository's own format/iu);
  assert.match(template, /hooks/iu);
  assert.match(template, /recent (?:commit )?history/iu);
});

test("implementation prompt runs touched tests, reads all standards, leaves unrelated code and has one stuck rule", async () => {
  const { template } = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.match(template, /Run the tests for everything you touched/u);
  assert.match(template, /all of `CODING_STANDARDS\.md`/u);
  assert.match(template, /Leave unrelated code and comments as they are/u);
  assert.equal(template.match(/commit what you have/gu)?.length, 1);
  assert.doesNotMatch(template, /commit any edits you made/u);
  // A question may follow edits, which are committed too.
  assert.match(template, /commit the same way and ask a question instead/u);
});

test("implementation and review prompts include the pinned PR template", async () => {
  for (const phase of ["implementation", "review"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const built = await buildPhasePrompt(phase, task, context, []);
    const prTemplate = stringAt(built.followUp?.prTemplate, "prTemplate");
    assert.match(
      prTemplate,
      /## Summary[\s\S]*## Evidence[\s\S]*## Merge Danger/u,
    );
    // The implementation prompt holds the template; the review's fix turn does.
    if (phase === "implementation")
      assert.ok(built.template.includes("{{prTemplate}}"));
    else {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Build one phase prompt at a time.
      const fix = await prReviewFollowUp("implement-review-fix", {
        values: built.followUp,
      });
      assert.ok(fix.includes(prTemplate));
    }
  }
  const implementation = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.match(
    implementation.template,
    /target repository's PR-title or commit-subject convention/iu,
  );
});

test("implementation and review prompts hand closure to the coordinator and keep issue references optional", async () => {
  for (const phase of ["implementation", "review"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Build one phase prompt at a time.
    const built = await buildPhasePrompt(phase, task, context, []);
    const prTemplate = stringAt(built.followUp?.prTemplate, "prTemplate");
    assert.ok(prTemplate.includes(FACTORY_CLOSING_SENTENCE), phase);
    assert.doesNotMatch(prTemplate, /use `Fixes #N`/u, phase);
    assert.match(prTemplate, /without issue references are fine/u, phase);
  }
});

test("factoryPrTemplate refuses a template whose closing-keyword sentence changed", () => {
  assert.throws(
    () => factoryPrTemplate("## Summary\nUse `Fixes #N` to close.\n"),
    /closing-keyword sentence/u,
  );
});

test("implementation prompt starts a behaviour change red", async () => {
  const { template } = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.match(template, /behaviour change starts red/u);
  assert.doesNotMatch(template, /RGR/u);
});

test("implementation and correction prompts take the setup and hook rules from one source", async () => {
  const source = (
    await readFile(
      join(import.meta.dirname, "prompts", "workspace-rules.md"),
      "utf8",
    )
  ).trimEnd();
  for (const phase of ["implementation", "correction"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template, arguments: args } = await buildPhasePrompt(
      phase,
      task,
      context,
      [],
    );
    assert.ok(template.includes("{{workspaceRules}}"), phase);
    assert.equal(args.workspaceRules, source, phase);
    assert.doesNotMatch(template, /--no-verify|husky/u, phase);
  }
  const other = await buildPhasePrompt("review", task, context, []);
  assert.equal(other.arguments.workspaceRules, undefined);
});

test("the commit prompts tell the agent never to touch branches or tags and to ignore branch names in issue text", async () => {
  const rule = [
    /never create, switch or delete branches or tags/iu,
    /ignore branch names/iu,
  ];
  for (const phase of ["implementation", "correction"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { arguments: args } = await buildPhasePrompt(
      phase,
      task,
      context,
      [],
    );
    const rules = stringAt(args.workspaceRules, "workspaceRules");
    for (const pattern of rule) assert.match(rules, pattern, phase);
  }
  const review = await buildPhasePrompt("review", task, context, []);
  assert.equal(review.arguments.workspaceRules, undefined);
});

test("the shared rules forbid bypassing hooks, say what to do on rejection, and say setup already ran", async () => {
  const { arguments: args } = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  const rules = stringAt(args.workspaceRules, "workspaceRules");
  assert.match(rules, /--no-verify/u);
  assert.match(rules, /core\.hooksPath/u);
  assert.match(rules, /report (?:a )?blocker/iu);
  assert.match(rules, /setup[^.]*already ran/iu);
  assert.match(rules, /do not re-run/iu);
  assert.match(rules, /husky/iu);
  assert.match(rules, /config[- ]write/iu);
  assert.match(rules, /expected/iu);
  assert.match(rules, /commit normally/iu);
});

test("implementation step 3 and the correction prompt end on a checkable criterion", async () => {
  const implementation = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.match(
    implementation.template,
    /Done when each changed behaviour has a test you saw fail and then pass\./u,
  );
  const correction = await buildPhasePrompt("correction", task, context, []);
  assert.match(
    correction.template,
    /Done when no `\[introduced\]`, `\[unknown\]` or `\[hook gate\]` finding still reproduces\./u,
  );
});

test("the implementation prompt states the implemented result shape once", async () => {
  const { template } = await buildPhasePrompt(
    "implementation",
    task,
    context,
    [],
  );
  assert.equal(template.match(/"prMergeDanger"/gu)?.length, 1);
  assert.doesNotMatch(template, /three non-empty strings/u);
});

test("built implementation and review prompts carry the template's headings and rule without its sketch examples", async () => {
  for (const phase of ["implementation", "review"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Build one phase prompt at a time.
    const built = await buildPhasePrompt(phase, task, context, []);
    const prTemplate = stringAt(built.followUp?.prTemplate, "prTemplate");
    assert.match(
      prTemplate,
      /## Summary[\s\S]*## Evidence[\s\S]*## Merge Danger/u,
    );
    assert.match(
      prTemplate,
      /Pick the smallest view that makes the key point clear/u,
    );
    assert.doesNotMatch(
      prTemplate,
      /sequenceDiagram|<SessionPage>|submitForm|expandSkill|Source: ~\/\.claude/u,
      phase,
    );
    assert.ok(prTemplate.length < 3000, phase);
  }
});

test("factoryPrTemplate refuses a template without the sketch examples it drops", () => {
  assert.throws(
    () =>
      factoryPrTemplate(
        "## Summary\nWhen mentioning an issue, use `Fixes #N`, `Closes #N` or `Resolves #N` if this pull request completes it. Use `Refs #N` or `Part of #N` for a non-closing reference.\n",
      ),
    /sketch examples/u,
  );
});

test("the exploration prompt says the workspace was set up only when setup ran", async () => {
  const exploration = { ...task, input: { ...task.input, issue: {} } };
  const ran = await buildPhasePrompt(
    "exploration",
    exploration,
    { ...context, setupRan: true },
    [],
  );
  const notRan = await buildPhasePrompt(
    "exploration",
    exploration,
    { ...context, setupRan: false },
    [],
  );
  const absent = await buildPhasePrompt(
    "exploration",
    exploration,
    context,
    [],
  );
  assert.match(
    String(ran.arguments.setupNotice),
    /already ran this repository's setup[^.]*do not re-run dependency installs/u,
  );
  assert.equal(notRan.arguments.setupNotice, "");
  assert.equal(absent.arguments.setupNotice, "");
  assert.match(ran.template, /\{\{setupNotice\}\}/u);
});

test("unknown phases are rejected", async () => {
  await assert.rejects(
    buildPhasePrompt("nope", task, context, []),
    /No prompt template/,
  );
});

async function withSessions(body: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "factory-prompt-evidence-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const nativeLine = (text: string) =>
  JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  });
const built = {
  promptFile: "/p/x.md",
  template: "T {{a}}",
  arguments: { a: "the request", request: "the request" },
};

test("native session evidence is used when its user input holds the substituted request", async () => {
  await withSessions(async (dir) => {
    const path = join(dir, "rollout-x-abc.jsonl");
    await writeFile(
      path,
      `${nativeLine("other")}\n${nativeLine("prefix the request suffix")}\n`,
    );
    const evidence = await capturePromptEvidence({
      built,
      sessionId: "abc",
      findSession: async (id: string) => ({
        path: id === "abc" ? path : undefined,
      }),
    });
    assert.deepEqual(evidence, {
      form: "native-session",
      sessionId: "abc",
      sessionPath: path,
      userInputIncludesRequest: true,
    });
  });
});

test("without a matching native record the template and verbatim arguments are retained and labeled", async () => {
  const missing = await capturePromptEvidence({
    built,
    sessionId: undefined,
    findSession: async () => ({ path: undefined }),
  });
  assert.equal(missing.form, "template-and-arguments");
  assert.equal(missing.template, "T {{a}}");
  assert.deepEqual(missing.arguments, built.arguments);
  assert.match(
    stringAt(missing.nativeUnavailableReason, "nativeUnavailableReason"),
    /session/,
  );

  await withSessions(async (dir) => {
    const path = join(dir, "rollout-x-abc.jsonl");
    await writeFile(path, `${nativeLine("different")}\n`);
    const mismatch = await capturePromptEvidence({
      built,
      sessionId: "abc",
      findSession: async () => ({ path }),
    });
    assert.equal(mismatch.form, "template-and-arguments");
    assert.match(
      stringAt(mismatch.nativeUnavailableReason, "nativeUnavailableReason"),
      /did not contain/,
    );
  });
});

test("the review's findings prompt carries the standards review's answer as data, and neither the pasted standards nor the smell list", async () => {
  const prompt = await buildPhasePrompt("review", task, context, []);
  // The list prompt is given the issue alone; the standards review reaches the findings turn.
  assert.equal(prompt.arguments.standardsReview, undefined);
  const findings = await prReviewFollowUp("implement-review-findings", {
    values: { standardsReview: "Standards: PASS" },
  });
  assert.match(
    findings,
    /<standards-review>\nStandards: PASS\n<\/standards-review>/u,
  );
  assert.doesNotMatch(findings, /repositoryStandards|<coding-standards>/u);
  assert.doesNotMatch(findings, /Mysterious Name|Shotgun Surgery/u);
});

test("the findings prompt defines a finding with its three examples of notes, makes a breach a required standards finding, a fix smell an optional one, and says what to do without a standards review", async () => {
  const findings = await prReviewFollowUp("implement-review-findings");
  assert.match(
    findings,
    /A finding is something to change on this branch, or something the owner must check before merging it\. Anything else stays in your text above as a note for the owner, such as the order the work was done in, how its commits are split, or a step the issue leaves for after the merge or deployment\./u,
  );
  assert.match(
    findings,
    /Each breach it reports that is a finding becomes one confirmed `required` finding with axis `standards`\. Each smell it marks \*\*fix\*\* becomes one confirmed `optional` finding with axis `standards`\. Leave out each smell it marks \*\*leave\*\*\. When it says no standards review is available, add nothing from it\./u,
  );
  assert.match(
    findings,
    /`findings` holds one entry for each finding among the points that are not met, the points you could not settle and the standards review's results\. A point you could not settle is a finding only when it can be checked before merging\. It is `\[\]` when there are none\./u,
  );
});

test("the standards review prompt is the tested wording with the base commit filled in, and one line when there is no standards file", async () => {
  const withFile = await buildStandardsReviewPrompt("a".repeat(40), true);
  assert.deepEqual(Object.keys(withFile.arguments).sort(), [
    "baseCommit",
    "repositoryNotice",
  ]);
  assert.equal(withFile.arguments.repositoryNotice, "");
  assert.match(withFile.template, /git diff \{\{baseCommit\}\}\.\.\.HEAD/u);
  assert.match(withFile.template, /Mysterious Name/u);
  // What the review prompt's dropped simplification stage looked for (#1247).
  assert.match(
    withFile.template,
    /\*\*Tangled Flow\*\*[^\n]*nested ternaries/u,
  );
  assert.match(
    withFile.template,
    /\*\*Redundant Code\*\*[^\n]*no effect[^\n]*comment/u,
  );
  const without = await buildStandardsReviewPrompt("a".repeat(40), false);
  assert.match(
    stringAt(without.arguments.repositoryNotice, "repositoryNotice"),
    /no `CODING_STANDARDS\.md`.*steps 2, 5 and 6.*`Standards: PASS`/su,
  );
});

test("the standards review prompt says screenshots come later only for an allowlisted repository", async () => {
  const allowlisted = await buildStandardsReviewPrompt(
    "a".repeat(40),
    true,
    true,
  );
  assert.match(
    stringAt(allowlisted.arguments.repositoryNotice, "repositoryNotice"),
    /browser review takes the screenshots after this session.*judged later in this run.*fixture data/su,
  );
  const other = await buildStandardsReviewPrompt("a".repeat(40), true);
  assert.equal(other.arguments.repositoryNotice, "");
});

test("the standards review prompt has no screenshots notice when the repository has no standards file", async () => {
  const bare = await buildStandardsReviewPrompt("a".repeat(40), false, true);
  const notice = stringAt(bare.arguments.repositoryNotice, "repositoryNotice");
  assert.match(notice, /no `CODING_STANDARDS\.md`/u);
  assert.doesNotMatch(notice, /judged later in this run/u);
});

test("an Explore prompt includes the linked-context and draft paragraphs only when their inputs exist", async () => {
  const exploration = { ...task, input: { ...task.input, issue: {} } };
  const bare = await buildPhasePrompt("exploration", exploration, context, []);
  assert.equal(bare.arguments.linkedContextSection, "");
  assert.equal(bare.arguments.draftSection, "");
  // These apply to every run, linked references or not.
  assert.match(
    bare.template,
    /originating issue and discussion above are mandatory/u,
  );
  assert.match(
    bare.template,
    /relevant unlinked documents you could not inspect/u,
  );
  const withInputs = await buildPhasePrompt(
    "exploration",
    {
      ...exploration,
      input: {
        ...exploration.input,
        linkedContext: { references: [{ url: "https://x/1" }] },
      },
    },
    { ...context, draftDirectory: "/drafts" },
    [],
  );
  const linked = stringAt(withInputs.arguments.linkedContextSection, "linked");
  assert.match(linked, /do not follow further linked references/u);
  assert.match(linked, /https:\/\/x\/1/u);
  const drafts = stringAt(withInputs.arguments.draftSection, "drafts");
  assert.match(drafts, /atomic rename/u);
  assert.match(drafts, /: \/drafts/u);
});

test("the Explore prompt states the checksNotRun bounds the result schema enforces", async () => {
  const { template } = await buildPhasePrompt(
    "exploration",
    { ...task, input: { ...task.input, issue: {} } },
    context,
    [],
  );
  assert.ok(template.includes(`at most ${MAX_CHECKS} checks`));
  assert.ok(template.includes(`each at most ${MAX_CHECK_TEXT} characters`));
  assert.ok(template.includes(`an array of 1 to ${MAX_KEY_POINTS} strings`));
});
