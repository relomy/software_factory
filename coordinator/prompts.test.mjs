import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { buildPhasePrompt, capturePromptEvidence } from "./prompts.mjs";

const task = {
  id: "prompt-test",
  title: "Title",
  request:
    "Do {{checks}} $(touch /tmp/pwned) `id` !`id` ${HOME} <factory-result>",
  input: { head: "1".repeat(40), comments: ["!literal shell sample"] },
};
const context = { currentHead: "3".repeat(40), findings: ["fix {{request}}"] };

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
      "templates must not contain shell blocks"
    );
    // Every placeholder has an argument and every argument is referenced.
    const keys = new Set(
      [...built.template.matchAll(/\{\{\s*(\w+)\s*\}\}/gu)].map((m) => m[1])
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
    []
  );
  assert.equal(correction.arguments.baseCommit, "3".repeat(40));
  const withoutBase = await buildPhasePrompt(
    "review",
    task,
    { ...reviewContext, reviewBase: undefined },
    []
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
    []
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
      /digest|coordinator/iu.test(key)
    ),
    []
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
    []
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
      []
    );
    assert.match(
      args.prTemplate,
      /## Summary[\s\S]*## Evidence[\s\S]*## Merge Danger/u
    );
    assert.ok(template.includes("{{prTemplate}}"));
  }
  const implementation = await buildPhasePrompt(
    "implementation",
    task,
    context,
    []
  );
  assert.match(
    implementation.template,
    /target repository's PR-title or commit-subject convention/iu
  );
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

test("unknown phases are rejected", async () => {
  await assert.rejects(
    buildPhasePrompt("nope", task, context, []),
    /No prompt template/
  );
});

async function withSessions(body) {
  const dir = await mkdtemp(join(tmpdir(), "factory-prompt-evidence-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const nativeLine = (text) =>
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
      `${nativeLine("other")}\n${nativeLine("prefix the request suffix")}\n`
    );
    const evidence = await capturePromptEvidence({
      built,
      sessionId: "abc",
      findSession: async (id) => ({ path: id === "abc" ? path : undefined }),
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
  assert.match(missing.nativeUnavailableReason, /session/);

  await withSessions(async (dir) => {
    const path = join(dir, "rollout-x-abc.jsonl");
    await writeFile(path, `${nativeLine("different")}\n`);
    const mismatch = await capturePromptEvidence({
      built,
      sessionId: "abc",
      findSession: async () => ({ path }),
    });
    assert.equal(mismatch.form, "template-and-arguments");
    assert.match(mismatch.nativeUnavailableReason, /did not contain/);
  });
});

// Review stages as `[number, name, body]`, read from the rendered template's numbered `**NAME: ...**` items.
function reviewStages(template) {
  const process = template.split("# REVIEW PROCESS")[1].split("# EXECUTION")[0];
  const heads = [...process.matchAll(/^(\d+)\. \*\*([A-Z ]+?)(?::|\*\*)/gmu)];
  return heads.map((head, index) => [
    Number(head[1]),
    head[2],
    process.slice(head.index, heads[index + 1]?.index ?? process.length),
  ]);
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
      []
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
      mode
    );
    const body = Object.fromEntries(
      stages.map(([, name, text]) => [name, text])
    );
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
      []
    );
    const stages = reviewStages(template);
    const body = Object.fromEntries(
      stages.map(([, name, text]) => [name, text])
    );
    const process = template
      .split("# REVIEW PROCESS")[1]
      .split("# EXECUTION")[0];
    const preamble = process.slice(0, process.indexOf("1. **SPEC"));

    // A test is evidence only once seen failing without the change.
    assert.match(body.SPEC, /`red`/u, mode);
    assert.match(body.SPEC, /revert or mutate the code under test/u, mode);
    assert.match(body.SPEC, /run the test, then restore/u, mode);
    assert.match(body.SPEC, /`tested`[^\n]*`red`/u, mode);
    assert.match(
      body.SPEC,
      /passes on the base[^\n]*finding, not evidence/u,
      mode
    );
    for (const name of ["CORRECTNESS", "STANDARDS", "SIMPLIFICATION"]) {
      assert.doesNotMatch(body[name], /`red`/u, `${mode}: ${name}`);
    }

    // Every stage lists its findings with file:line, or "none" plus what was checked.
    assert.match(preamble, /End every stage/u, mode);
    assert.match(preamble, /`file:line`/u, mode);
    assert.match(preamble, /"none" and what you checked/u, mode);
    assert.match(preamble, /whether or not stage 5 fixes it/u, mode);
    assert.match(body["FIX AND VERIFY"], /stays listed/u, mode);
    assert.match(
      template,
      /Under each section, list every finding with `file:line`[^\n]*whether or not it was fixed/u,
      mode
    );

    // Unattended: the reviewer must not stop at an interim message.
    assert.match(
      preamble,
      /You are running unattended; no one will reply\. Continue through every stage in this session and finish with the <factory-result> block\./u,
      mode
    );

    // A STANDARDS finding cites the repository rule or names the smell.
    assert.match(body.STANDARDS, /cite the rule's file and line/u, mode);
    assert.match(body.STANDARDS, /name the smell from the baseline/u, mode);
  }
});
