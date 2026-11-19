// Issue activity: the coordinator-owned `agent:in-progress` label on an explicitly associated source issue.
//
// The label describes managed executions only: runs whose state directory is the canonical one (by physical
// identity), so it is never a claim about unmanaged runs, other hosts or global inactivity. Reporting is
// ancillary: every failure here is contained and never changes how an execution ends.
import { randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  TERMINAL_STATUSES,
  executionRun,
  recordKind,
} from "./execution-run.mjs";

export const ACTIVITY_LABEL = "agent:in-progress";
export const ATTENTION_LABEL = "agent:needs-attention";
const OPERATOR_ACTION_OUTCOMES = new Set([
  "failed",
  "checks-failed",
  "needs-human",
]);
// One small total budget per synchronization (observe, delta, verify and at most one fresh retry).
export const SYNC_BUDGET_MS = 10_000;
const DETAIL_LIMIT = 300;

export function issueNeedsAttention(state) {
  return (
    state?.publicationNeedsAttention === true ||
    (state?.activity?.managesAttention === true &&
      OPERATOR_ACTION_OUTCOMES.has(state.status))
  );
}

const SKIP_EXPLANATIONS = {
  "alternate-state-directory":
    "the state directory is not the canonical one, so this run is unmanaged",
  "scope-unverifiable":
    "the state directory's scope could not be verified, so it is treated as unmanaged",
  "no-writers": "--no-writers makes no GitHub writes",
  fixture: "the fixture runner makes no GitHub writes",
  "missing-association": "no explicit source issue is associated with this run",
};

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Normalizes one explicit source issue to `{ repo, issue }` (repository lower-cased, issue a positive integer) or
 * throws. Nothing here infers a source: it validates only what an operator or task author supplied.
 */
export function normalizeSourceIssue(value, label = "source issue") {
  const valid =
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.repo === "string" &&
    REPOSITORY.test(value.repo) &&
    Number.isSafeInteger(value.issue) &&
    value.issue > 0;
  if (!valid)
    throw new Error(
      `Invalid ${label}: expected { "repo": "owner/name", "issue": <positive integer> }`
    );
  return { repo: value.repo.toLowerCase(), issue: value.issue };
}

/**
 * The explicit association a manual task file carries in `input.sourceIssue`, or undefined.
 */
export function taskSourceIssue(task) {
  const value = task?.input?.sourceIssue;
  if (value === undefined || value === null) return undefined;
  return normalizeSourceIssue(value, "input.sourceIssue");
}

/**
 * Parses `--source-issue`: `<number>` in the default repository (a name, or a function that resolves it only when
 * the bare form needs it), or `<owner>/<name>#<number>`.
 */
export function parseSourceIssueFlag(text, defaultRepo) {
  const full = /^([^#\s]+)#(\d+)$/.exec(text);
  const bare = /^(\d+)$/.exec(text);
  if (!full && !bare)
    throw new Error(
      "--source-issue requires <number> or <owner>/<name>#<number>"
    );
  const repo = full
    ? full[1]
    : typeof defaultRepo === "function"
      ? defaultRepo()
      : defaultRepo;
  if (!repo)
    throw new Error(
      "--source-issue <number> needs --repo to name its repository; otherwise use <owner>/<name>#<number>"
    );
  return normalizeSourceIssue(
    { repo, issue: Number(full ? full[2] : bare[1]) },
    "--source-issue"
  );
}

/** Whether a saved association is exactly a normalized-valid `{ repo, issue }` (no other keys). */
export function isSourceAssociation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).sort().join() !== "issue,repo") return false;
  try {
    normalizeSourceIssue(value);
    return true;
  } catch {
    return false;
  }
}

export const describeSourceIssue = (source) => `${source.repo}#${source.issue}`;

/** Whether two normalized associations name the same repository and issue. */
export function sameSourceIssue(left, right) {
  return (
    left.repo.toLowerCase() === right.repo.toLowerCase() &&
    left.issue === right.issue
  );
}

/**
 * Refuses a supplied association that differs from the one saved with a run. Pure and run before any retained work
 * is reopened or changed: a changed association is never silently retargeted, whatever the report configuration. A
 * legacy record with no saved association takes the supplied one (or none); nothing is ever inferred.
 */
export function assertSourceAssociation({ saved, supplied, taskId, retained }) {
  if (!saved || !supplied || sameSourceIssue(saved, supplied)) return;
  throw new Error(
    `Task ${taskId} is saved with source issue ${describeSourceIssue(saved)} but ${describeSourceIssue(supplied)} was supplied; a resume never retargets saved work${retained ? `; the ${retained}` : ""}`
  );
}

/**
 * Normalizes what a `createTracker` returns: a bare tracker, or `{ tracker, identity }` when the transport was built
 * for one run alone. Returns `{ tracker, identity? }` (identity as `{ mode, login }`), or undefined for no tracker.
 */
export function normalizeCreatedTracker(made) {
  if (!made) return undefined;
  if (typeof made.readIssueLabels === "function") return { tracker: made };
  const { tracker, identity } = made;
  return {
    tracker,
    ...(identity
      ? { identity: { mode: identity.mode, login: identity.login ?? null } }
      : {}),
  };
}

const bounded = (value) => {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text;
};

// Runs `work` but gives up when the budget signal aborts, even when the transport ignores the signal. A detached
// transport call can still take effect remotely, but nothing local continues from it.
function within(signal, work) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(work)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Brings the remote label in line with current local facts: observe, apply only the named delta, verify.
 * The caller owns the directory lease (nothing here acquires one) and never sees a throw from this function.
 *
 * - `createTracker({ signal })` builds `{ readIssueLabels, addIssueLabel, removeIssueLabel }` (each takes
 *   `{ repo, issue, signal }`; add and remove also take `label`). It runs inside the budget and is contained; a
 *   construction still running when `signal` aborts must not change local state afterwards.
 * - `loadFacts()` reloads the current authoritative local facts: `{ source, desired: "present" | "absent" }`,
 *   or null when no safe decision exists. It runs again before every retry.
 * - `record(diagnostic)` saves the bounded latest diagnostic. A failed save before a mutation skips the
 *   mutation; a failed save afterwards means the effect is never claimed confirmed.
 *
 * Returns `{ status, detail }`: `confirmed`, `unchanged`, `skipped`, `failed` or `unknown`. These describe the
 * transport attempt only; they are never a lifecycle state.
 */
export async function synchronizeActivity({
  createTracker,
  loadFacts,
  record,
  label = ACTIVITY_LABEL,
  budgetMs = SYNC_BUDGET_MS,
}) {
  const budget = new AbortController();
  const timer = setTimeout(
    () => budget.abort(new Error(`synchronization exceeded ${budgetMs} ms`)),
    budgetMs
  );
  const { signal } = budget;
  const save = async (diagnostic) => {
    try {
      await record({ ...diagnostic, at: new Date().toISOString() });
      return true;
    } catch {
      return false;
    }
  };
  let operation = "observe";
  // True while a mutation may have taken effect that no observation has yet judged.
  let uncertain = false;
  try {
    const tracker = await within(signal, () => createTracker({ signal }));
    if (!tracker) return { status: "skipped", detail: "no tracker available" };
    for (let pass = 0; pass < 2; pass += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const facts = await loadFacts();
      if (!facts) return { status: "skipped", detail: "no safe local facts" };
      const { source } = facts;
      const want = facts.desired === "present";
      operation = want ? "add" : "remove";
      const request = { repo: source.repo, issue: source.issue, signal };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const current = await within(signal, () =>
        tracker.readIssueLabels(request)
      );
      if (current.includes(label) === want) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        await save({ operation, status: "unchanged" });
        return { status: "unchanged" };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      if (!(await save({ operation, status: "pending" })))
        return {
          status: "failed",
          detail: "the attempt could not be recorded; nothing was changed",
        };
      let mutationError;
      uncertain = true;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        await within(signal, () =>
          want
            ? tracker.addIssueLabel({ ...request, label })
            : tracker.removeIssueLabel({ ...request, label })
        );
      } catch (error) {
        // The effect may have happened: only the next observation decides, never a replay.
        mutationError = error;
        if (signal.aborted) throw error;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const verified = await within(signal, () =>
        tracker.readIssueLabels(request)
      );
      uncertain = false;
      if (verified.includes(label) === want) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        return (await save({ operation, status: "confirmed" }))
          ? { status: "confirmed" }
          : {
              status: "unknown",
              detail: "the confirmation could not be recorded",
            };
      }
      if (pass === 1 || signal.aborted)
        throw mutationError ?? new Error("the label did not reach its target");
    }
    return { status: "failed", detail: "unreachable" };
  } catch (error) {
    const status = signal.aborted || uncertain ? "unknown" : "failed";
    await save({ operation, status, detail: bounded(error) });
    return { status, detail: bounded(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a state directory is the canonical one, by physical identity (device and inode, following symlinks and
 * ancestor aliases), never by comparing paths. An absent canonical directory is not created: the run is simply
 * alternate. Any other inspection failure is reported as unverifiable.
 */
export async function resolveActivityScope({
  stateDirectory,
  canonicalDirectory,
}) {
  let canonical;
  try {
    canonical = await stat(canonicalDirectory, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR")
      return { managed: false, reason: "alternate-state-directory" };
    return { managed: false, reason: "scope-unverifiable" };
  }
  try {
    const current = await stat(stateDirectory, { bigint: true });
    return current.dev === canonical.dev && current.ino === canonical.ino
      ? { managed: true }
      : { managed: false, reason: "alternate-state-directory" };
  } catch {
    return { managed: false, reason: "scope-unverifiable" };
  }
}

// Explore's end is evidenced by `finalEndedAt`, saved atomically only after runner close and retained-head capture.
// A saved termination alone is not that evidence: `normal` and `deadline` were saved at an early checkpoint, and the
// timestamp is an end fact (when the lifecycle ended), never proof of when processes stopped.
//
// Legacy records (saved before activity existed, so with no activity facts) have no timestamp. They are accepted only
// where their own content proves the one save that follows cleanup wrote them. Before `finalEndedAt`, Explore saved
// its state at checkpoints that carried only `normal` (after the investigation) or `deadline` (before cleanup), and
// again once after runner close; every other termination value, and the top-level error text, were set only in memory
// until that last save. An operator abandonment is never cleanup evidence, whatever termination it wrote.
const EARLY_CHECKPOINT_TERMINATIONS = new Set(["normal", "deadline"]);

export function exploreFinalEnded(record) {
  if (record.terminationReason == null) return false;
  if (typeof record.finalEndedAt === "string")
    return Number.isFinite(Date.parse(record.finalEndedAt));
  if (record.activity !== undefined || record.activityHistory !== undefined)
    return false;
  if (
    Array.isArray(record.events) &&
    record.events.some((event) => event?.type === "operator-abandoned")
  )
    return false;
  if (record.endedAt !== undefined) return false;
  if (typeof record.terminationReason !== "string") return false;
  if (!EARLY_CHECKPOINT_TERMINATIONS.has(record.terminationReason)) return true;
  return (
    record.terminationReason === "normal" && typeof record.error === "string"
  );
}

const validTime = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const nonempty = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The durably saved operator abandonment of one saved record, validated for what it claims: exactly one
 * `operator-abandoned` event, saved after the latest attempt began, whose execution identity (task, kind, run) matches this record, with a reason, a
 * readable decision time and the stopped-work attestation with any supplied evidence reference, over a recorded end (a
 * terminal engine outcome, or an Explore termination with an end time). Pure. Returns `{ present: false }` when the
 * record carries none, `{ present: true, event }` when it is trustworthy, and `{ present: true, problem }` when it
 * is present but ambiguous or corrupt, which is never read as an abandonment and never guessed around.
 *
 * It is the operator's decision, not cleanup evidence: it says nothing about when processes stopped or whether
 * cleanup or publication succeeded.
 */
export function abandonmentEvidence(record) {
  const events = Array.isArray(record?.events)
    ? record.events.filter((event) => event?.type === "operator-abandoned")
    : [];
  if (events.length === 0) return { present: false };
  const problem = (why) => ({ present: true, problem: why });
  if (events.length > 1) return problem("more than one abandonment is saved");
  const [event] = events;
  const kind = recordKind(record);
  const execution = event.execution;
  if (!execution || typeof execution !== "object")
    return problem("it names no execution");
  if (execution.taskId !== record.taskId || execution.kind !== kind)
    return problem("it names a different execution");
  const { runId } = executionRun(record, record.taskId);
  if ((execution.runId ?? null) !== runId)
    return problem("it names a different run");
  if (!validTime(event.at)) return problem("its decision time is unreadable");
  if (!nonempty(event.reason)) return problem("it records no reason");
  if (event.attestation?.stoppedWorkAttested !== true)
    return problem("it lacks the stopped-work attestation");
  if (
    event.attestation.evidence !== undefined &&
    !nonempty(event.attestation.evidence)
  )
    return problem("its supplied evidence reference is invalid");
  // A later attempt supersedes it: the decision is about the execution as it was, never a later one.
  if (
    record.events.findLastIndex((e) => e?.type === "activity-attempt-started") >
    record.events.indexOf(event)
  )
    return problem("it predates the latest attempt");
  const ended =
    kind === "engine"
      ? TERMINAL_STATUSES.has(record.status)
      : typeof record.terminationReason === "string" &&
        (validTime(record.finalEndedAt) || validTime(record.endedAt));
  if (!ended) return problem("the record does not carry a recorded end");
  return { present: true, event };
}

/**
 * Whether a saved record has a recorded end: an engine record's terminal status, or an Explore record's final-end
 * evidence. An operator abandonment is separate (see `recordResolved`).
 */
export const recordEnded = (record) =>
  recordKind(record) === "explore"
    ? exploreFinalEnded(record)
    : TERMINAL_STATUSES.has(record.status);

/**
 * Whether a saved record is resolved for admission and repair: it has a recorded end, or (for Explore) trustworthy
 * operator-abandonment evidence. An engine abandonment is saved as a terminal status, so it already counts as ended.
 */
export const recordResolved = (record) =>
  recordKind(record) === "explore"
    ? exploreResolved(record)
    : TERMINAL_STATUSES.has(record.status);

/**
 * Whether an Explore record is resolved for admission and repair: it carries final-end evidence, or an operator
 * explicitly abandoned it (trustworthy abandonment evidence). Neither proves cleanup beyond what each states.
 */
export function exploreResolved(record) {
  if (exploreFinalEnded(record)) return true;
  const abandonment = abandonmentEvidence(record);
  return abandonment.present && !abandonment.problem;
}

// Legacy readiness side files may carry a parent's identity or damaged contents. Execution-shaped records with a
// borrowed identity remain ambiguous and are refused.
const LEGACY_SIDE_FILE = /^(publication|answer)-/;

function isLegacySideFile(name, record) {
  if (!LEGACY_SIDE_FILE.test(name)) return false;
  return !(
    Array.isArray(record.history) ||
    record.kind === "explore" ||
    record.status === "running" ||
    TERMINAL_STATUSES.has(record.status)
  );
}

/**
 * Refuses managed admission while the canonical directory holds unresolved or ambiguous execution. Run under the
 * existing lease. It reads only the recognized top-level records of this one directory (never a scan of other
 * directories), and skips the selected task's own record, which has its own supported-recovery guards. A lock that
 * is absent, a saved terminal outcome or a manually cleared stale lock is not proof that descendants stopped, so
 * only a saved terminal engine outcome (an operator-abandoned running engine record is saved as one), a
 * final-ended Explore record or an explicitly abandoned Explore record counts as resolved.
 */
export async function assertCanonicalAdmission({
  stateDirectory,
  selectedTaskId,
}) {
  const refuse = (name, why) => {
    throw new Error(
      `Managed activity refused: ${name} ${why}. Resolve it first (inspect and stop its work, then use a supported resume or explicit abandonment); a missing lock or manually cleared lease does not resolve it`
    );
  };
  for (const name of (await readdir(stateDirectory)).sort()) {
    if (!name.endsWith(".json") || name === `${selectedTaskId}.json`) continue;
    let record;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      record = JSON.parse(await readFile(join(stateDirectory, name), "utf8"));
    } catch {
      if (LEGACY_SIDE_FILE.test(name)) continue;
      refuse(name, "is corrupt or unreadable");
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      if (LEGACY_SIDE_FILE.test(name)) continue;
      refuse(name, "is not a recognizable record");
    }
    if (typeof record.taskId !== "string") continue;
    if (record.taskId !== basename(name, ".json")) {
      if (isLegacySideFile(name, record)) continue;
      refuse(name, "has an identity that does not match its filename");
    }
    const abandonment = abandonmentEvidence(record);
    if (recordKind(record) === "explore") {
      if (exploreResolved(record)) continue;
      refuse(
        name,
        abandonment.problem
          ? `is an Explore record whose abandonment evidence cannot be trusted (${abandonment.problem})`
          : "is an Explore record without trustworthy final-end evidence"
      );
    }
    if (TERMINAL_STATUSES.has(record.status)) continue;
    if (abandonment.present)
      refuse(
        name,
        `is not ended and its abandonment evidence cannot be trusted (${abandonment.problem ?? "it is not ended"})`
      );
    refuse(
      name,
      record.status === "running"
        ? `is an unresolved running execution${record.sourceAssociation ? "" : " (legacy, no source association)"}`
        : "has an unrecognized status"
    );
  }
}

// The association saved with this run's own record, or undefined for a new or legacy record. The caller holds the lease.
async function savedSourceAssociation(statePath, taskId) {
  let saved;
  try {
    saved = JSON.parse(await readFile(statePath, "utf8"));
  } catch {
    return undefined;
  }
  if (saved?.taskId !== taskId || !saved.sourceAssociation) return undefined;
  return normalizeSourceIssue(saved.sourceAssociation, "saved source issue");
}

/**
 * Decides this execution's policy under the lease and returns its lifecycle controller. Throws only for an
 * admission refusal of a managed run. `accept` saves association, policy and attempt, then adds the label;
 * `finalize` removes it from a saved terminal outcome. Neither throws.
 */
export async function admitActivity({
  activity,
  stateDirectory,
  taskId,
  statePath,
  persist,
}) {
  const warn = activity.warn ?? (() => {});
  const budgetMs = activity.budgetMs ?? SYNC_BUDGET_MS;
  // The explicit source issue is the one supplied, else the one already saved with this run (a resume that names none
  // inherits it). A legacy record with none saved is never inferred from: without one the run skips visibly.
  const source =
    activity.source ?? (await savedSourceAssociation(statePath, taskId));
  let skipReason = source ? activity.skipReason : "missing-association";
  if (!skipReason) {
    const scope = await resolveActivityScope({
      stateDirectory,
      canonicalDirectory: activity.canonicalDirectory,
    });
    if (!scope.managed) skipReason = scope.reason;
  }
  if (!skipReason)
    await assertCanonicalAdmission({ stateDirectory, selectedTaskId: taskId });

  let state;
  let attempt;
  let enabled = false;

  const facts = (want, requiresEnd) => async () => {
    let saved;
    try {
      saved = JSON.parse(await readFile(statePath, "utf8"));
    } catch {
      return null;
    }
    if (saved.activity?.attempt !== attempt) return null;
    if (!saved.sourceAssociation) return null;
    // An Explore record has no engine status: it ends when its final-end evidence is saved.
    const ended = recordEnded(saved);
    const running =
      recordKind(saved) === "explore" ? !ended : saved.status === "running";
    // The saved attempt must own the requested running or terminal projection.
    if (requiresEnd ? !ended : !running) return null;
    return { source: saved.sourceAssociation, desired: want };
  };

  const record = async (diagnostic, field) => {
    if (state.activity.attempt !== attempt)
      throw new Error("a later attempt owns this record");
    // A diagnostic that was not saved is never left in memory, where a later save would make it a claim.
    const previous = state.activity[field];
    const adoptsIdentity = builtIdentity && !state.writerIdentity;
    if (adoptsIdentity) state.writerIdentity = builtIdentity;
    state.activity[field] = {
      ...diagnostic,
      ...(diagnostic.detail ? { detail: bounded(diagnostic.detail) } : {}),
      attempt,
    };
    try {
      // `bookkeeping` is the injected persistence for diagnostics: it gets the save and decides whether it runs.
      await (activity.bookkeeping ?? ((_, save) => save()))(diagnostic, () =>
        persist(statePath, state)
      );
    } catch (error) {
      state.activity[field] = previous;
      if (adoptsIdentity) delete state.writerIdentity;
      throw error;
    }
  };

  // The writer identity of a transport built for this run alone (a task-file run has no report writers), saved with
  // the run as the writers' would be. It is only remembered here and saved by `record`, inside the live attempt: a
  // construction that finishes after its budget ended never touches saved state.
  let builtIdentity;
  const createTracker = async ({ signal } = {}) => {
    const { tracker, identity } =
      normalizeCreatedTracker(await activity.createTracker({ source })) ?? {};
    if (identity && !signal?.aborted) builtIdentity = identity;
    return tracker;
  };

  const synchronize = async (
    want,
    { label = ACTIVITY_LABEL, ended = want === "absent" } = {}
  ) => {
    const outcome = await synchronizeActivity({
      createTracker,
      loadFacts: facts(want, ended),
      record: (diagnostic) =>
        record(diagnostic, label === ACTIVITY_LABEL ? "sync" : "attentionSync"),
      label,
      budgetMs,
    });
    if (outcome.status === "failed" || outcome.status === "unknown") {
      const operation = want === "present" ? "add" : "removal";
      const detail = outcome.detail ? `: ${outcome.detail}` : "";
      const credential = activity.unattended
        ? ' --unattended --writer-token-file "$FACTORY_WRITER_TOKEN_FILE"'
        : "";
      const repair =
        ended || label === ATTENTION_LABEL
          ? `; after the execution ends, run node coordinator/cli.mjs repair-activity --task-id ${taskId}${credential}`
          : "";
      warn(
        `Activity label ${label} ${operation} ${outcome.status}${detail}; execution is unaffected${repair}`
      );
    }
    return outcome;
  };

  return {
    async accept(loaded) {
      state = loaded;
      const saved = state.sourceAssociation;
      const supplied = source;
      // A changed association was refused before the run was reopened; here only a legacy record can be missing it.
      const reason = skipReason;
      if (state.activity?.attempt) {
        // A resume is a new attempt: earlier end and removal evidence stays history, never current.
        (state.activityHistory ??= []).push(state.activity);
      }
      attempt = randomUUID();
      if (supplied && !saved) state.sourceAssociation = { ...supplied };
      state.activity = {
        label: ACTIVITY_LABEL,
        policy: reason ? "skipped" : "enabled",
        ...(reason ? { skipReason: reason } : {}),
        attempt,
        ...(activity.clearAttention ? { managesAttention: true } : {}),
        acceptedAt: new Date().toISOString(),
      };
      (state.events ??= []).push({
        type: "activity-attempt-started",
        attempt,
        policy: state.activity.policy,
        ...(reason ? { skipReason: reason } : {}),
        at: new Date().toISOString(),
      });
      if (reason) {
        warn(
          `Activity label ${ACTIVITY_LABEL} skipped (${reason}: ${SKIP_EXPLANATIONS[reason] ?? "not applicable"}); execution and publication proceed normally`
        );
      }
      try {
        await persist(statePath, state);
      } catch (error) {
        // Without durable acceptance there is no label attempt.
        warn(
          `Activity label ${ACTIVITY_LABEL} not added: acceptance could not be saved (${bounded(error)})`
        );
        return;
      }
      if (reason) return;
      enabled = true;
      await synchronize("present");
      if (activity.clearAttention)
        await synchronize("absent", { label: ATTENTION_LABEL, ended: false });
    },
    async finalize() {
      if (!enabled) return;
      const removal = await synchronize("absent");
      if (!["confirmed", "unchanged"].includes(removal.status)) return;
      if (issueNeedsAttention(state))
        await synchronize("present", { label: ATTENTION_LABEL, ended: true });
      else if (
        state.activity.managesAttention &&
        !["confirmed", "unchanged"].includes(
          state.activity.attentionSync?.status
        )
      )
        await synchronize("absent", { label: ATTENTION_LABEL, ended: true });
    },
  };
}
