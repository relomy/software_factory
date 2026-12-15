// The gh tracker's issue labels: observe an issue's labels, add or remove one named label, and keep the writer
// credential out of every diagnostic. Private to `coordinator/gh.ts`.

import { redact } from "../redaction.ts";

/**
 * The tracker's one gh call: the arguments, stdin, an abort signal, and the activity operation and label it reports.
 * Resolves with gh's stdout.
 */
export type GhCall = (
  args: string[],
  input?: string,
  signal?: AbortSignal,
  operation?: string,
  activityLabel?: string,
) => Promise<string>;

// Rewrites the message, the stack (which repeats the message) and an Error cause, so the original text survives nowhere.
function redactError(error: Error, secrets: readonly string[]) {
  error.message = redact(error.message, secrets);
  if (error.stack) error.stack = redact(error.stack, secrets);
  if (error.cause instanceof Error) redactError(error.cause, secrets);
}

/** `call`, with the writer secrets and credential shapes redacted in any failure message: gh stderr must never carry the credential. */
export function redactingCall(
  call: GhCall,
  secrets: () => readonly string[],
): GhCall {
  return async (...args) => {
    try {
      return await call(...args);
    } catch (error) {
      if (error instanceof Error) redactError(error, secrets());
      throw error;
    }
  };
}

/** What the label operations are built over: the tracker's repository, the writer secrets to keep out of an error, and its gh call. */
interface IssueLabelDependencies {
  repo: string;
  secrets: () => readonly string[];
  call: GhCall;
}

/** The issue whose labels are read: `repo` is the repository the caller expects this tracker to write to. */
interface LabelRequest {
  repo: string;
  issue: number;
  signal?: AbortSignal;
}

/** An add or remove also names the one label. */
interface NamedLabelRequest extends LabelRequest {
  label: string;
}

/** One entry of `gh api .../labels`, as far as it is read here (unvalidated JSON). */
interface GhLabel {
  name: string;
}

/** A failed gh call: the runner's error, with the HTTP status when gh printed one. */
interface GhError {
  status?: number;
  message: string;
}

export function issueLabelOperations({
  repo,
  secrets,
  call,
}: IssueLabelDependencies) {
  // Issue activity labels: complete observation and one named label added or removed, nothing else. GitHub
  // documents POST .../labels as adding to the existing labels (PUT is the replacing form, never used here) but
  // does not say a missing label is refused, so the label's existence is checked first and it is never created.
  const redacted = redactingCall(call, secrets);
  const labelCall = async (
    repoName: string,
    args: string[],
    input?: string,
    signal?: AbortSignal,
    operation?: string,
    activityLabel?: string,
  ) => {
    // GitHub slugs are case-insensitive and the saved association is lower-cased, so the match is too.
    if (String(repoName).toLowerCase() !== repo.toLowerCase())
      throw new Error(`This tracker writes to ${repo}, not ${repoName}`);
    return redacted(args, input, signal, operation, activityLabel);
  };

  async function readIssueLabels({
    repo: repoName,
    issue,
    signal,
  }: LabelRequest) {
    const out = await labelCall(
      repoName,
      [
        "api",
        `repos/${repo}/issues/${issue}/labels?per_page=100`,
        "--paginate",
        "--slurp",
      ],
      undefined,
      signal,
      "activity label read",
    );
    const pagesOfLabels = JSON.parse(out || "null") as GhLabel[][] | null;
    const labels = Array.isArray(pagesOfLabels) ? pagesOfLabels.flat() : null;
    if (!labels || labels.some((label) => typeof label?.name !== "string"))
      throw new Error("GitHub returned an incomplete label list");
    return labels.map((label) => label.name);
  }

  async function addIssueLabel({
    repo: repoName,
    issue,
    label,
    signal,
  }: NamedLabelRequest) {
    try {
      await labelCall(
        repoName,
        ["api", `repos/${repo}/labels/${encodeURIComponent(label)}`],
        undefined,
        signal,
        "activity label existence read",
        label,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      // oxlint-disable-next-line eslint/preserve-caught-error -- Preserve the label failure summary without retaining raw transport fields or nested causes.
      throw new Error(
        (error as GhError)?.status === 404
          ? `Repository label ${label} could not be found or accessed; it is not created. If missing, create it with gh label create ${label} (${(error as GhError).message})`
          : `Repository label ${label} cannot be read; it is not created (${(error as GhError).message})`,
      );
    }
    try {
      await labelCall(
        repoName,
        [
          "api",
          "--method",
          "POST",
          `repos/${repo}/issues/${issue}/labels`,
          "--input",
          "-",
        ],
        JSON.stringify({ labels: [label] }),
        signal,
        "activity label add",
        label,
      );
    } catch (error) {
      if (signal?.aborted || (error as GhError)?.status !== 404) throw error;
      // oxlint-disable-next-line eslint/preserve-caught-error -- Keep the label setup guidance without retaining raw transport fields or causes.
      throw new Error(
        `Repository label ${label} could not be added; if missing, create it with gh label create ${label} (${(error as GhError).message})`,
      );
    }
  }

  async function removeIssueLabel({
    repo: repoName,
    issue,
    label,
    signal,
  }: NamedLabelRequest) {
    try {
      await labelCall(
        repoName,
        [
          "api",
          "--method",
          "DELETE",
          `repos/${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`,
        ],
        undefined,
        signal,
        "activity label remove",
        label,
      );
    } catch (error) {
      if (signal?.aborted || (error as GhError)?.status !== 404) throw error;
      // oxlint-disable-next-line eslint/preserve-caught-error -- Preserve the failure summary without retaining raw transport fields or causes.
      throw new Error(
        `Repository label ${label} could not be removed; it may not be on the issue or may not exist (${(error as GhError).message})`,
      );
    }
  }
  return { readIssueLabels, addIssueLabel, removeIssueLabel };
}
