// Phase outcome: what the coordinator requires of a phase once the model's result was read, and the model work kept
// when a phase fails after the model ran. The runner passes its head, working-tree and summary reads as lazy
// accessors, called at use time so a patched runner method is still the one that runs.
import { isOptionalArray, isOptionalString, isRecord } from "./json-record.ts";
import { humanStopOf } from "./result-shape.ts";

// The fields of the model's parsed result that this module reads.
interface ModelOutput {
  result?: unknown;
  questions?: unknown;
  blocker?: unknown;
  file?: unknown;
  question?: unknown;
  summary?: unknown;
  choices?: unknown;
  details?: unknown;
  findings?: unknown;
  criteria?: unknown;
  testFilesRead?: unknown;
  screenshotEvidence?: unknown;
  audit?: unknown;
  prReview?: unknown;
  prTitle?: unknown;
  prSummary?: unknown;
  prEvidence?: unknown;
  prMergeDanger?: unknown;
}

interface PhaseReaders {
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  summarizeUncommittedChanges: (status: string) => Promise<unknown>;
}

// An error that carries what the model left.
interface ModelWorkCarrier {
  sourceGitChanges?: unknown;
  modelWork?: unknown;
}

/** What `attachModelWork` keeps of a failed phase: the commit the model left and its own account. */
export interface ModelWork {
  head?: string;
  summary?: string;
  choices?: unknown[];
  blocker?: string;
  details?: string;
}

const isModelWork = (value: unknown): value is ModelWork =>
  isRecord(value) &&
  isOptionalString(value.head) &&
  isOptionalString(value.summary) &&
  isOptionalString(value.blocker) &&
  isOptionalString(value.details) &&
  isOptionalArray(value.choices);

/** The model work `attachModelWork` put on a thrown error. An error without it, or with a `modelWork` of the wrong shape, has none: the phase keeps nothing of the model's work. */
export function modelWorkOf(error: unknown): ModelWork | undefined {
  if (!isRecord(error)) return undefined;
  return isModelWork(error.modelWork) ? error.modelWork : undefined;
}

// Whether `output` claims an implementation or correction is done, so the outcome requires a commit and a clean
// worktree of it.
export const claimsCompletion = (phase: string, output: unknown) =>
  (phase === "implementation" || phase === "correction") &&
  typeof output === "object" &&
  output !== null &&
  !humanStopOf(phase, output);

// Whether the head moved off the phase's starting head to a commit the model's turns recorded.
export const headIsRecordedCommit = (
  head: string,
  beforeHead: string,
  commits: { sha?: string }[],
) => head !== beforeHead && commits.some((commit) => commit.sha === head);

// What the coordinator requires of a phase once the model's result was read: the worktree and head it left,
// and the result it reports. A throw here is caught by run(), which attaches the model's work to it.
export async function finishPhase(
  phase: string,
  {
    result,
    output,
    beforeHead,
  }: {
    result: { commits: { sha?: string }[] };
    output: ModelOutput;
    beforeHead: string;
  },
  {
    readHead,
    readWorkingTreeStatus,
    summarizeUncommittedChanges,
  }: PhaseReaders,
) {
  if (phase === "conflict") {
    // The model edits files and nothing else: the coordinator makes the merge commit, so a moved head is a violation.
    if ((await readHead()) !== beforeHead || result.commits.length > 0)
      throw new Error("The conflict phase must not create commits");
    return output.result === "needs-human"
      ? { result: "needs-human", ...fieldsOf(output, ["file", "question"]) }
      : { result: "resolved", ...fieldsOf(output, ["summary"]) };
  }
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
        "Review left uncommitted changes in the Sandcastle worktree",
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
          ...fieldsOf(output, [
            "findings",
            "criteria",
            "testFilesRead",
            "screenshotEvidence",
            "audit",
          ]),
          ...(output.prReview === true ? { prReview: true } : {}),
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
          : `${phase} reported a blocker after moving the head without a recorded commit`,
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
  // A correction that changes nothing may be right: a check that failed by chance passes again. It reports the head it
  // was given, and the coordinator reruns the checks on it rather than believe the model.
  const unchanged =
    phase === "correction" &&
    afterHead === beforeHead &&
    result.commits.length === 0;
  if (
    !unchanged &&
    !headIsRecordedCommit(afterHead, beforeHead, result.commits)
  ) {
    throw new Error(
      `${phase} must create and commit its changes before reporting completion`,
    );
  }
  if (afterStatus)
    throw new Error(
      `${phase} left uncommitted changes in the Sandcastle worktree`,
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
  error: unknown,
  phase: string,
  output: unknown,
  beforeHead: string,
  { readHead }: Pick<PhaseReaders, "readHead">,
) {
  if (typeof error !== "object" || error === null) return;
  const modelWork = await salvageModelWork(
    phase,
    output as ModelOutput | undefined,
    beforeHead,
    {
      readHead,
    },
  );
  if (
    modelWork &&
    (modelWork.head ||
      (error as ModelWorkCarrier).sourceGitChanges ||
      (phase === "review" &&
        REVIEW_NARRATIVE_FIELDS.some((field) => field in modelWork)))
  )
    (error as ModelWorkCarrier).modelWork = modelWork;
}

// The model's own account and the commit it left on the task branch for a phase that failed after the model
// was invoked. Nothing is claimed that cannot be read: an unparseable result or an unmoved head contributes
// nothing, and no work at all returns undefined. `output` is the model's parsed result, undefined when the model
// run threw or its result was not readable.
async function salvageModelWork(
  phase: string,
  output: ModelOutput | undefined,
  beforeHead: string,
  { readHead }: Pick<PhaseReaders, "readHead">,
) {
  const narrative = output
    ? fieldsOf(
        output,
        phase === "review"
          ? [...NARRATIVE_FIELDS, "details"]
          : NARRATIVE_FIELDS,
      )
    : {};
  let head: string | undefined;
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
  summary: (value: unknown) => typeof value === "string",
  details: (value: unknown) => typeof value === "string",
  findings: Array.isArray,
  criteria: Array.isArray,
  testFilesRead: (value: unknown) =>
    Array.isArray(value) && value.every((file) => typeof file === "string"),
  // Read by `readReviewFindings`, which keeps only a valid rung.
  screenshotEvidence: (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
  // Its shape is the coordinator's `auditError` check, made before this; here an audit is present when an object.
  audit: (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
  choices: Array.isArray,
  file: (value: unknown) => typeof value === "string",
  question: (value: unknown) => typeof value === "string",
  blocker: (value: unknown) => typeof value === "string",
  prTitle: (value: unknown) => value !== undefined,
  prSummary: (value: unknown) => value !== undefined,
  prEvidence: (value: unknown) => value !== undefined,
  prMergeDanger: (value: unknown) => value !== undefined,
};
type ForwardedField = keyof typeof FORWARDED_FIELDS;
const NARRATIVE_FIELDS: ForwardedField[] = ["summary", "choices", "blocker"];
const REVIEW_NARRATIVE_FIELDS: ForwardedField[] = ["summary", "details"];
const REVIEW_PULL_REQUEST_TEXT_FIELDS: ForwardedField[] = [
  "prSummary",
  "prEvidence",
  "prMergeDanger",
];
const PULL_REQUEST_TEXT_FIELDS: ForwardedField[] = [
  "prTitle",
  ...REVIEW_PULL_REQUEST_TEXT_FIELDS,
];

function fieldsOf(output: ModelOutput, names: ForwardedField[]) {
  return Object.fromEntries(
    names
      .filter((name) => FORWARDED_FIELDS[name](output[name]))
      .map((name) => [name, output[name]]),
  );
}
