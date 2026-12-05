// Phase outcome: what the coordinator requires of a phase once the model's result was read, and the model work kept
// when a phase fails after the model ran. The runner passes its head, working-tree and summary reads as lazy
// accessors, called at use time so a patched runner method is still the one that runs.
import { humanStopOf } from "./result-shape.ts";

// What the coordinator requires of a phase once the model's result was read: the worktree and head it left,
// and the result it reports. A throw here is caught by run(), which attaches the model's work to it.
export async function finishPhase(
  phase,
  { result, output, beforeHead },
  { readHead, readWorkingTreeStatus, summarizeUncommittedChanges }
) {
  if (phase === "exploration") {
    if ((await readHead()) !== beforeHead || result.commits.length > 0)
      throw new Error("Explore must not create commits");
    // Independent runs retain experimental edits for diagnosis; legacy runs discard the workspace.
    return output;
  }
  if (phase === "review") {
    // The reviewer may edit and commit; the coordinator validates the exact resulting commit.
    const afterHead = await readHead();
    const afterStatus = await readWorkingTreeStatus();
    if (afterStatus)
      throw new Error(
        "Review left uncommitted changes in the Sandcastle worktree"
      );
    const { questions, blocker } = output;
    const narrative = fieldsOf(output, REVIEW_NARRATIVE_FIELDS);
    if (output.result === "blocked")
      return { result: "blocked", blocker, head: afterHead, ...narrative };
    return output.result === "question"
      ? { result: "question", questions, head: afterHead, ...narrative }
      : {
          result: "reviewed",
          head: afterHead,
          reviewedHead: beforeHead,
          ...narrative,
          ...fieldsOf(output, REVIEW_PULL_REQUEST_TEXT_FIELDS),
        };
  }

  const narrative = fieldsOf(output, NARRATIVE_FIELDS);
  const afterHead = await readHead();
  const afterStatus = await readWorkingTreeStatus();
  const stop = humanStopOf(phase, output);
  if (stop) {
    // A blocked run or a question may end honestly incomplete after edits. Uncommitted edits stay in the worktree and
    // are summarised for the report; they are not a contract violation. Moving the head still needs a recorded commit.
    if (
      afterHead !== beforeHead &&
      !result.commits.some((commit) => commit.sha === afterHead)
    ) {
      throw new Error(
        stop.result === "question"
          ? `${phase} asked a question after moving the head without a recorded commit`
          : `${phase} reported a blocker after moving the head without a recorded commit`
      );
    }
    const diffSummary = afterStatus
      ? await summarizeUncommittedChanges(afterStatus)
      : undefined;
    return {
      ...stop,
      ...(afterHead !== beforeHead ? { head: afterHead } : {}),
      ...narrative,
      ...(diffSummary ? { diffSummary } : {}),
    };
  }
  if (
    afterHead === beforeHead ||
    !result.commits.some((commit) => commit.sha === afterHead)
  ) {
    throw new Error(
      `${phase} must create and commit its changes before reporting completion`
    );
  }
  if (afterStatus)
    throw new Error(
      `${phase} left uncommitted changes in the Sandcastle worktree`
    );
  return {
    result: "implemented",
    head: afterHead,
    ...narrative,
    ...fieldsOf(output, PULL_REQUEST_TEXT_FIELDS),
  };
}

// Once the model was invoked, a phase failure of any kind keeps what the model left. The head is claimed only
// when it moved off the phase's starting head. A readable review account or an account rejected by the source
// git guard can also be kept without a moved head.
export async function attachModelWork(
  error,
  phase,
  output,
  beforeHead,
  { readHead }
) {
  if (typeof error !== "object" || error === null) return;
  const modelWork = await salvageModelWork(phase, output, beforeHead, {
    readHead,
  });
  if (
    modelWork &&
    (modelWork.head ||
      error.sourceGitChanges ||
      (phase === "review" &&
        REVIEW_NARRATIVE_FIELDS.some((field) => field in modelWork)))
  )
    error.modelWork = modelWork;
}

// The model's own account and the commit it left on the task branch for a phase that failed after the model
// was invoked. Nothing is claimed that cannot be read: an unparseable result or an unmoved head contributes
// nothing, and no work at all returns undefined. `output` is the model's parsed result, undefined when the model
// run threw or its result was not readable.
async function salvageModelWork(phase, output, beforeHead, { readHead }) {
  const narrative = output
    ? fieldsOf(
        output,
        phase === "review" ? [...NARRATIVE_FIELDS, "details"] : NARRATIVE_FIELDS
      )
    : {};
  let head;
  try {
    const afterHead = await readHead();
    if (afterHead !== beforeHead) head = afterHead;
  } catch {
    // The worktree is unreadable; report no head.
  }
  const work = { ...(head ? { head } : {}), ...narrative };
  return Object.keys(work).length > 0 ? work : undefined;
}

// Result fields the runner forwards as written, each with what makes it present. The model's account is typed;
// pull request text is only checked for presence, because the engine owns the rules for a valid title and body.
const FORWARDED_FIELDS = {
  summary: (value) => typeof value === "string",
  details: (value) => typeof value === "string",
  choices: Array.isArray,
  blocker: (value) => typeof value === "string",
  prTitle: (value) => value !== undefined,
  prBody: (value) => value !== undefined,
};
const NARRATIVE_FIELDS = ["summary", "choices", "blocker"];
const REVIEW_NARRATIVE_FIELDS = ["summary", "details"];
const PULL_REQUEST_TEXT_FIELDS = ["prTitle", "prBody"];
const REVIEW_PULL_REQUEST_TEXT_FIELDS = ["prBody"];

function fieldsOf(output, names) {
  return Object.fromEntries(
    names
      .filter((name) => FORWARDED_FIELDS[name](output[name]))
      .map((name) => [name, output[name]])
  );
}
