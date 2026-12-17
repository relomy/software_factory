// Phase prompts: template files, verbatim arguments and phase guidance, and the prompt evidence kept for a turn.
// The review prompt's stages are in prompts-review.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import {
  buildPhasePrompt,
  capturePromptEvidence,
  context,
  task,
} from "./prompts-fixture.ts";
import { FACTORY_CLOSING_SENTENCE, factoryPrTemplate } from "./prompts.ts";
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
  assert.equal(review.arguments.baseCommit, "4".repeat(40));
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
  assert.equal(withoutBase.arguments.baseCommit, "3".repeat(40));
});

test("review prompt receives the existing pull request text", async () => {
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
  assert.equal(built.arguments.currentPrTitle, existing.title);
  assert.equal(built.arguments.currentPrBody, existing.body);
  assert.match(built.template, /preserves the existing footer identity/u);
  assert.doesNotMatch(built.template, /prTitle/u);
  assert.match(built.template, /implementation owns the read-only PR title/u);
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
  assert.match(template, /commit conventions/iu);
  assert.match(template, /hooks/iu);
  assert.match(template, /recent (?:commit )?history/iu);
});

test("implementation and review prompts include the pinned PR template", async () => {
  for (const phase of ["implementation", "review"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template, arguments: args } = await buildPhasePrompt(
      phase,
      task,
      context,
      [],
    );
    assert.match(
      stringAt(args.prTemplate, "prTemplate"),
      /## Summary[\s\S]*## Evidence[\s\S]*## Merge Danger/u,
    );
    assert.ok(template.includes("{{prTemplate}}"));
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
    const { arguments: args } = await buildPhasePrompt(
      phase,
      task,
      context,
      [],
    );
    const prTemplate = stringAt(args.prTemplate, "prTemplate");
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

test("implementation and correction prompts forbid bypassing hooks and say what to do on rejection", async () => {
  for (const phase of ["implementation", "correction"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template } = await buildPhasePrompt(phase, task, context, []);
    assert.match(template, /--no-verify/u, phase);
    assert.match(template, /core\.hooksPath/u, phase);
    assert.match(template, /report (?:a )?blocker/iu, phase);
  }
});

test("implementation and correction prompts say setup already ran and a husky config-write denial is expected", async () => {
  for (const phase of ["implementation", "correction"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const { template } = await buildPhasePrompt(phase, task, context, []);
    assert.match(template, /setup[^.]*already ran/iu, phase);
    assert.match(template, /do not re-run/iu, phase);
    assert.match(template, /husky/iu, phase);
    assert.match(template, /config[- ]write/iu, phase);
    assert.match(template, /expected/iu, phase);
    assert.match(template, /core\.hooksPath/u, phase);
    assert.match(template, /commit normally/iu, phase);
    assert.match(template, /--no-verify/u, phase);
  }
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

test("the review prompt carries the repository's coding standards when it has them", async () => {
  const prompt = await buildPhasePrompt(
    "review",
    task,
    { ...context, repositoryStandards: "# Rules\n- Flag a thing.\n" },
    [],
  );
  assert.ok(prompt.template.includes("{{repositoryStandards}}"));
  assert.match(
    stringAt(prompt.arguments.repositoryStandards, "repositoryStandards"),
    /- Flag a thing\./u,
  );
});

test("the review prompt says so when the repository has no coding standards file, and invents no rules", async () => {
  for (const repositoryStandards of [undefined, "", "  \n"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state cannot race.
    const prompt = await buildPhasePrompt(
      "review",
      task,
      { ...context, repositoryStandards },
      [],
    );
    assert.equal(
      prompt.arguments.repositoryStandards,
      "This repository has no CODING_STANDARDS.md.",
    );
  }
});

test("the review prompt reports standards 'none' only against the supplied rules, and keeps clean reports short", async () => {
  const prompt = await buildPhasePrompt("review", task, context, []);
  assert.match(prompt.template, /name the rule/u);
  assert.match(prompt.template, /does not apply/u);
});
