import assert from "node:assert/strict";
import test from "node:test";
import { resultShapeError } from "./result-shape.ts";

const PHASES = ["implementation", "review", "correction"] as const;
// What each phase prompt promises as a fitting block.
const FITTING: Record<
  (typeof PHASES)[number],
  Array<{ result: string; [key: string]: unknown }>
> = {
  implementation: [
    { result: "implemented", summary: "Done.", choices: ["a"] },
    { result: "question", questions: ["Which one?"], blocker: "Stuck." },
  ],
  correction: [
    { result: "implemented", summary: "Fixed." },
    { result: "question", questions: ["Which one?"] },
  ],
  review: [
    { result: "reviewed", summary: "Spec\n- none" },
    { result: "question", questions: ["Which one?"] },
  ],
};

for (const phase of PHASES) {
  test(`${phase}: a block that fits the shape has no error`, () => {
    for (const value of FITTING[phase])
      assert.equal(resultShapeError(phase, value), undefined, value.result);
  });

  test(`${phase}: JSON that is not an object has an error`, () => {
    for (const value of [[], "x", null, 3, true])
      assert.match(
        resultShapeError(phase, value) as string,
        new RegExp(`^${phase} phase must return a structured object`),
      );
  });

  test(`${phase}: a result the phase does not allow has an error naming it`, () => {
    assert.equal(
      resultShapeError(phase, { result: "bogus" }),
      `Unsupported ${phase} result: bogus`,
    );
    assert.equal(
      resultShapeError(phase, {}),
      `Unsupported ${phase} result: undefined`,
    );
  });
}

test("synthetic: the review prompt's wrong result approved is not a review result, and the allowed set can be widened", () => {
  assert.equal(
    resultShapeError("review", { result: "approved" }),
    "Unsupported review result: approved",
  );
  assert.equal(
    resultShapeError(
      "review",
      { result: "approved" },
      { allowedResults: ["approved"] },
    ),
    undefined,
  );
});

test("synthetic: a question without questions, with an empty array and with an empty string each have their own error", () => {
  for (const phase of PHASES) {
    const [absent, empty, emptyString, notArray] = [
      { result: "question" },
      { result: "question", questions: [] },
      { result: "question", questions: [""] },
      { result: "question", questions: "Which one?" },
    ].map((value) => resultShapeError(phase, value));
    assert.equal(new Set([absent, empty, emptyString, notArray]).size, 4);
    assert.match(absent as string, /no "questions"/);
    assert.match(empty as string, /empty array/);
    assert.match(emptyString as string, /non-empty strings/);
    assert.match(notArray as string, /must be an array/);
  }
});

test("synthetic: summary and blocker must be strings and choices an array, when present", () => {
  for (const phase of ["implementation", "correction", "review"]) {
    const result = phase === "review" ? "reviewed" : "implemented";
    assert.match(
      resultShapeError(phase, { result, summary: 3 }) as string,
      /summary/,
    );
    assert.match(
      resultShapeError(phase, { result, blocker: {} }) as string,
      /blocker/,
    );
    assert.match(
      resultShapeError(phase, { result, choices: "a" }) as string,
      /choices/,
    );
    assert.equal(
      resultShapeError(phase, { result, summary: "", choices: [] }),
      undefined,
    );
  }
});

test("synthetic: a question list rejects any non-string or empty item, wherever it sits", () => {
  for (const phase of PHASES)
    for (const questions of [
      ["Which one?", ""],
      ["", "Which one?"],
      [3],
      ["Which one?", null],
      [{ text: "Which one?" }],
    ])
      assert.equal(
        resultShapeError(phase, { result: "question", questions }),
        `${phase} questions must contain only non-empty strings`,
        JSON.stringify(questions),
      );
  assert.equal(
    resultShapeError("review", {
      result: "question",
      questions: ["One?", "Two?"],
    }),
    undefined,
  );
});

test("synthetic: a valid question result still has its summary, blocker and choices checked", () => {
  const question = { result: "question", questions: ["Which one?"] };
  for (const phase of PHASES) {
    assert.match(
      resultShapeError(phase, { ...question, summary: 3 }) as string,
      /summary must be a string/,
    );
    assert.match(
      resultShapeError(phase, { ...question, blocker: 3 }) as string,
      /blocker must be a string/,
    );
    assert.match(
      resultShapeError(phase, { ...question, choices: "a" }) as string,
      /choices must be an array/,
    );
  }
});

test("synthetic: an unknown phase has an error naming it, unless the caller supplies the allowed results", () => {
  assert.equal(
    resultShapeError("bogus", { result: "implemented" }),
    "Unknown task phase: bogus",
  );
  assert.equal(
    resultShapeError(
      "bogus",
      { result: "implemented" },
      { allowedResults: ["implemented"] },
    ),
    undefined,
  );
});

const EXPLORATION_KEYS = [
  "question",
  "reproduction",
  "findings",
  "competingExplanations",
  "solutions",
  "verdictReason",
  "nextAction",
  "limitations",
  "conclusion",
  "baseline",
  "missingEvidence",
];
const EXPERIMENT_KEYS = [
  "name",
  "condition",
  "commands",
  "changes",
  "expected",
  "observed",
];

function experiment(overrides = {}) {
  return {
    ...Object.fromEntries(EXPERIMENT_KEYS.map((key) => [key, `${key} text`])),
    artifacts: ["notes/run.txt"],
    ...overrides,
  };
}

function exploration(overrides = {}) {
  return {
    result: "complete",
    verdict: "easy-call",
    keyPoints: ["key point"],
    ...Object.fromEntries(EXPLORATION_KEYS.map((key) => [key, `${key} text`])),
    experiments: [experiment()],
    ...overrides,
  };
}

test("exploration: a complete or inconclusive block that fits the shape has no error", () => {
  for (const result of ["complete", "inconclusive"])
    assert.equal(
      resultShapeError("exploration", exploration({ result })),
      undefined,
    );
  assert.equal(
    resultShapeError("exploration", exploration({ experiments: [] })),
    undefined,
  );
  assert.equal(
    resultShapeError(
      "exploration",
      exploration({ experiments: [experiment({ artifacts: [] })] }),
    ),
    undefined,
  );
});

test("exploration: each required text field must be a non-blank string", () => {
  for (const key of EXPLORATION_KEYS)
    for (const bad of [undefined, "", "   \n\t", 3, null, ["x"]])
      assert.equal(
        resultShapeError("exploration", exploration({ [key]: bad })),
        `exploration requires non-empty ${key}`,
        `${key}=${JSON.stringify(bad)}`,
      );
});

test("exploration: experiments must be an array, which may be empty", () => {
  for (const bad of [undefined, null, "none", {}])
    assert.equal(
      resultShapeError("exploration", exploration({ experiments: bad })),
      "exploration requires an experiments array (empty when no modified conditions were tested)",
      JSON.stringify(bad),
    );
});

test("exploration: each experiment field must be a non-blank string, in any experiment", () => {
  for (const key of EXPERIMENT_KEYS)
    for (const bad of [undefined, "", "  \t", 3, null])
      for (const experiments of [
        [experiment({ [key]: bad })],
        [experiment(), experiment({ [key]: bad })],
      ])
        assert.equal(
          resultShapeError("exploration", exploration({ experiments })),
          `exploration experiment requires non-empty ${key}`,
          `${key}=${JSON.stringify(bad)}`,
        );
  for (const bad of [null, undefined, "text", 3])
    assert.equal(
      resultShapeError("exploration", exploration({ experiments: [bad] })),
      "exploration experiment requires non-empty name",
    );
});

test("exploration: an experiment's artifacts must be an array of non-blank strings", () => {
  const message =
    "exploration experiment requires an artifacts array of relative paths";
  for (const artifacts of [
    undefined,
    null,
    "notes/run.txt",
    {},
    [""],
    ["  "],
    [3],
    [null],
    ["notes/run.txt", ""],
    ["notes/run.txt", 3],
    ["", "notes/run.txt"],
  ])
    assert.equal(
      resultShapeError(
        "exploration",
        exploration({ experiments: [experiment({ artifacts })] }),
      ),
      message,
      JSON.stringify(artifacts),
    );
  assert.equal(
    resultShapeError(
      "exploration",
      exploration({
        experiments: [experiment({ artifacts: ["a.txt", "dir/b.txt"] })],
      }),
    ),
    undefined,
  );
});

test("exploration: a question result needs questions like any other phase", () => {
  assert.equal(
    resultShapeError("exploration", exploration({ result: "question" }), {
      allowedResults: ["question"],
    }),
    'exploration question result has no "questions" array',
  );
});
