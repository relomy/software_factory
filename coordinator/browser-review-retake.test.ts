// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The retake of a browser review's screenshots after its fix turn: which set is published, at which commit, and what the
// review says when the retake cannot finish. The implement run's review, through the fake sandbox of the browser fixtures.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  factoryResult,
  withBrowserRunner,
  type AgentRun,
  type Script,
} from "./browser-review-fixtures.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (body: string) => Buffer.concat([SIGNATURE, Buffer.from(body)]);
const FIXED = "9".repeat(40);
const FIXED_AGAIN = "8".repeat(40);

// Later in the history, oldest first: the reviewed head, then each fix commit.
const order = (commit: string) => [FIXED, FIXED_AGAIN].indexOf(commit) + 1;

const finding = {
  axis: "spec",
  title: "Cut off on phones",
  path: "src/components/Card.tsx",
  line: 3,
  body: "The card is cut off at 390 px.",
  severity: "required",
  confirmed: true,
};
const fixedReply = (commit: string) =>
  factoryResult({
    result: "fixed",
    outcomes: [{ number: 1, status: "fixed", reason: null, commit }],
    prSummary: null,
    prEvidence: null,
    prMergeDanger: null,
  });
const retakeReply = (status: "fixed" | "unresolved") =>
  factoryResult({
    result: "fixed",
    outcomes: [
      {
        number: 1,
        status,
        reason: status === "fixed" ? null : "Still cut off.",
        commit: null,
      },
    ],
  });

const directoryOf = (prompt: string) =>
  /`([^`]*\/screenshots)`/u.exec(prompt)![1]!;

interface Evidence {
  codeCommit?: string;
  unmetNote?: string;
  screenshots: { name: string; path: string }[];
  earlierSets?: { codeCommit?: string; screenshots: { name: string }[] }[];
}

// A review that takes `taken` before the fix, commits FIXED (and FIXED_AGAIN after a second fix), and answers each
// retake with the next of `retakes`: a verdict and the screenshots it takes, or an error.
async function reviewWith({
  taken = ["after--card--390.png", "before--card--390.png"],
  retakes,
  uiAfterFix = true,
  secondFix = false,
  fixReply,
  correction = false,
}: {
  taken?: string[];
  retakes: Array<{ verdict: "fixed" | "unresolved"; names: string[] } | Error>;
  uiAfterFix?: boolean;
  secondFix?: boolean;
  fixReply?: (commit: string) => string;
  // The check turn takes no screenshots; the Correction turn does.
  correction?: boolean;
}) {
  let head: string | undefined;
  const prompts: string[] = [];
  const queue = [...retakes];
  let fixes = 0;
  const script: Script = {
    diff: () => ({
      exitCode: 0,
      stdout: "src/components/Card.tsx\0",
      stderr: "",
    }),
    head: () => head,
    findings: [finding],
    command: (command) => {
      if (
        /^git diff --name-only --no-renames -z [0-9a-f]+ [0-9a-f]+$/u.test(
          command,
        )
      )
        return {
          exitCode: 0,
          stdout: uiAfterFix ? "src/components/Card.tsx\0" : "README.md\0",
          stderr: "",
        };
      const range = /^git rev-list --reverse (\w+)\.\.(\w+)$/u.exec(command);
      if (range)
        return {
          exitCode: 0,
          stdout: order(range[2]!) > order(range[1]!) ? `${range[2]}\n` : "",
          stderr: "",
        };
      return undefined;
    },
    agent: async (run: AgentRun) => {
      if (correction) return;
      const directory = directoryOf(run.promptArgs.browserValidation!);
      await Promise.all(
        taken.map((name) => writeFile(join(directory, name), png(name))),
      );
    },
    turn: async (prompt) => {
      prompts.push(prompt);
      if (/none were retained/u.test(prompt)) {
        const directory = directoryOf(prompt);
        await Promise.all(
          taken.map((name) => writeFile(join(directory, name), png(name))),
        );
        return factoryResult({ result: "reviewed" });
      }
      if (/^Now fix the confirmed findings/u.test(prompt)) {
        fixes += 1;
        head = fixes === 1 || !secondFix ? FIXED : FIXED_AGAIN;
        return (fixReply ?? fixedReply)(head);
      }
      const next = queue.shift();
      if (next === undefined) throw new Error("no retake scripted");
      if (next instanceof Error) throw next;
      const directory = directoryOf(prompt);
      await Promise.all(
        next.names.map((name) =>
          writeFile(join(directory, name), png(`${name}-${head}`)),
        ),
      );
      return retakeReply(next.verdict);
    },
  };
  async function takeReview() {
    let outcome: { review: unknown; records: Evidence[] } | undefined;
    await withBrowserRunner(
      { setupCommands: ["npm ci"], script },
      async (harness) => {
        const review = await harness.review();
        outcome = {
          review,
          records: harness.evidence.flatMap(
            (item) => (item.browserValidation as Evidence | undefined) ?? [],
          ),
        };
      },
    );
    return outcome!;
  }
  const result = await takeReview();
  return { ...result, prompts, fixes };
}

const names = (record: Evidence) =>
  record.screenshots.map(({ name }) => name).toSorted();

test("a fix that touches a UI path gets its screenshots retaken, and the retake is published at the final head", async () => {
  const { records, prompts } = await reviewWith({
    retakes: [{ verdict: "fixed", names: ["after--card--390.png"] }],
  });
  const record = records.at(-1)!;
  assert.equal(record.codeCommit, FIXED);
  // The retake's after screenshot, with the base's before screenshot carried over.
  assert.deepEqual(names(record), [
    "after--card--390.png",
    "before--card--390.png",
  ]);
  assert.match(prompts.at(-1)!, /after--card--390\.png/u);
  assert.equal(record.unmetNote, undefined);
  assert.equal(record.earlierSets?.length, 1);
});

test("a fix that touches no UI path is not retaken", async () => {
  const { records, prompts } = await reviewWith({
    uiAfterFix: false,
    retakes: [],
  });
  assert.equal(prompts.length, 1);
  assert.equal(records.at(-1)!.earlierSets, undefined);
});

test("a problem still visible gets one more fix and one more retake, then is unresolved", async () => {
  const { review, records, fixes } = await reviewWith({
    secondFix: true,
    retakes: [
      { verdict: "unresolved", names: ["after--card--390.png"] },
      { verdict: "unresolved", names: ["after--card--390.png"] },
    ],
  });
  assert.equal(fixes, 2);
  assert.equal(records.at(-1)!.codeCommit, FIXED_AGAIN);
  const [item] = (review as { findings: { disposition: string }[] }).findings;
  assert.equal(item!.disposition, "unresolved");
});

test("a retake that fails leaves the earlier set published, with the fix not checked visually", async () => {
  const { records } = await reviewWith({ retakes: [new Error("crash")] });
  const record = records.at(-1)!;
  assert.match(record.unmetNote!, /Fix not checked visually/u);
  assert.deepEqual(names(record), [
    "after--card--390.png",
    "before--card--390.png",
  ]);
  assert.equal(record.earlierSets, undefined);
});

test("a retake with the same number of screenshots under another name is partial, and never replaces the set", async () => {
  const { records } = await reviewWith({
    retakes: [{ verdict: "fixed", names: ["after--other--390.png"] }],
  });
  const record = records.at(-1)!;
  assert.match(record.unmetNote!, /Fix not checked visually/u);
  assert.ok(!names(record).includes("after--other--390.png"));
  assert.equal(record.earlierSets, undefined);
});

test("after a Correction turn, a retake that fails leaves the earlier set labelled with the commit it was taken at, not the final head", async () => {
  const { records } = await reviewWith({
    correction: true,
    retakes: [new Error("crash")],
  });
  const record = records.at(-1)!;
  assert.match(record.unmetNote!, /Fix not checked visually/u);
  assert.notEqual(record.codeCommit, FIXED);
});
