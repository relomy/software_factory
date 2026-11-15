// Explicit repair of a stale activity label for safely ended engine or Explore work.
//
// Canonical-only: it takes the existing directory lease once, freshly reloads the selected and the other recognized
// records, observes the current labels and removes the coordinator-owned label only when everything agrees the
// work ended. It never reruns execution, and it never abandons, resumes, publishes or rewrites an outcome. A
// delayed HTTP effect cannot be fenced: a later fresh repair converges once outstanding effects settle.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ACTIVITY_LABEL,
  TERMINAL_STATUSES,
  abandonmentEvidence,
  assertCanonicalAdmission,
  exploreFinalEnded,
  exploreResolved,
  resolveActivityScope,
  synchronizeActivity,
} from "./activity.mjs";
import {
  acquireLease,
  defaultStateDirectory,
  releaseLease,
} from "./engine.mjs";
import { executionRun, saveRecordAtomically } from "./abandon.mjs";
import { credentialToken } from "./credential.mjs";
import {
  WRITER_TOKEN_ENV,
  createGhRunner,
  createGhTracker,
  resolveWriterIdentity,
} from "./gh.mjs";

const TEXT_LIMIT = 2000;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

class RepairRefused extends Error {}

const refuse = (message) => {
  throw new RepairRefused(`Repair refused: ${message}`);
};

const validSource = (source) =>
  source !== null &&
  typeof source === "object" &&
  !Array.isArray(source) &&
  Object.keys(source).sort().join() === "issue,repo" &&
  typeof source.repo === "string" &&
  REPOSITORY.test(source.repo) &&
  Number.isSafeInteger(source.issue) &&
  source.issue > 0;

// The process that saved the end is known to have finished (runner close and final synchronization) only when the
// diagnostics linked to the execution record its end. Anything else is outstanding stale-owner/cleanup uncertainty.
async function processEndRecorded(directory, state, taskId) {
  const { runId } = executionRun(state, taskId);
  if (!runId) return false;
  try {
    const text = await readFile(
      join(directory, "diagnostics", taskId, "coordinator-lifecycle.jsonl"),
      "utf8"
    );
    return text.split("\n").some((line) => {
      try {
        const entry = JSON.parse(line);
        return (
          entry?.taskId === taskId &&
          entry.runId === runId &&
          entry.event === "run-ended"
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Freshly reloads the recognized records of the canonical directory and decides whether the selected execution
 * is a known safely ended, associated engine or Explore execution with its activity enabled. Returns the facts repair may act
 * on, or throws a refusal. Reads only; the caller holds the lease.
 */
async function loadCurrent({ directory, taskId, acknowledgement }) {
  try {
    await assertCanonicalAdmission({
      stateDirectory: directory,
      selectedTaskId: taskId,
    });
  } catch (error) {
    refuse(
      error instanceof Error
        ? error.message.replace(/^Managed activity refused: /u, "")
        : String(error)
    );
  }
  let state;
  try {
    state = JSON.parse(
      await readFile(join(directory, `${taskId}.json`), "utf8")
    );
  } catch (error) {
    if (error?.code === "ENOENT")
      refuse(`No saved state record exists for task ${taskId}`);
    refuse(`The saved record for task ${taskId} is corrupt or unreadable`);
  }
  if (!state || typeof state !== "object" || Array.isArray(state))
    refuse(`The saved record for task ${taskId} is not a recognizable record`);
  if (state.taskId !== taskId)
    refuse(`The saved record's identity does not match task ${taskId}`);
  if (state.kind !== undefined && state.kind !== "explore")
    refuse(`Task ${taskId} is a record of an unsupported kind`);
  // An operator abandonment counts only when its saved evidence is trustworthy for this execution; present but
  // ambiguous or corrupt evidence is refused, never guessed around.
  const abandonment = abandonmentEvidence(state);
  if (abandonment.problem)
    refuse(
      `Task ${taskId} has abandonment evidence that cannot be trusted (${abandonment.problem})`
    );
  const abandoned = abandonment.present;
  if (state.kind === "explore") {
    if (!exploreResolved(state))
      refuse(
        `Task ${taskId} is an Explore record without trustworthy final-end evidence`
      );
  } else if (!TERMINAL_STATUSES.has(state.status)) {
    refuse(
      `Task ${taskId} has not ended (saved status ${JSON.stringify(state.status)}); resolve it first with a supported resume or explicit abandonment`
    );
  }
  if (!state.sourceAssociation)
    refuse(
      `Task ${taskId} has no source association (an unassociated legacy record)`
    );
  if (!validSource(state.sourceAssociation))
    refuse(`Task ${taskId} has an invalid source association`);
  const activity = state.activity;
  if (!activity || typeof activity.attempt !== "string" || !activity.attempt)
    refuse(`Task ${taskId} has an associated record with no activity attempt`);
  if (activity.policy !== "enabled")
    refuse(
      `Task ${taskId} did not report activity (skipped: ${activity.skipReason ?? "unknown"})`
    );
  const started = (Array.isArray(state.events) ? state.events : []).filter(
    (event) => event?.type === "activity-attempt-started"
  );
  if (
    started.at(-1)?.attempt !== activity.attempt ||
    (activity.sync && activity.sync.attempt !== activity.attempt)
  )
    refuse(
      `Task ${taskId} has activity facts that do not correlate with its current attempt`
    );
  // Explore saves its end fact only after cleanup, so the saved final-end evidence is enough; an engine's terminal
  // save precedes cleanup, so it needs the correlated process end, the operator's attested abandonment (which says
  // the work was inspected and stopped, and is saved in the repair event) or an explicit acknowledgement.
  const ended =
    state.kind === "explore"
      ? exploreFinalEnded(state)
      : await processEndRecorded(directory, state, taskId);
  const viaAbandonment = !ended && abandoned;
  if (!ended && !viaAbandonment && !acknowledgement)
    refuse(
      `Task ${taskId} ended, but there is no correlated record that the process ended and finished cleanup; inspect and stop any remaining work, then repeat with --acknowledge-uncertainty "<what you inspected>"`
    );
  return {
    source: { ...state.sourceAssociation },
    attempt: activity.attempt,
    acknowledged: !ended && !viaAbandonment,
    basis: viaAbandonment ? "operator-abandonment" : undefined,
  };
}

/**
 * Removes the stale activity label of one safely ended engine execution in the canonical state directory.
 * Resolves `{ taskId, source, status, detail }` where `status` is `confirmed`, `unchanged`, `failed` or
 * `unknown` (the transport attempt, never a lifecycle fact); throws when repair is refused.
 *
 * `createTracker({ source })` builds the label tracker (see `synchronizeActivity`). Every retry reloads the local
 * records and the current labels, and a record that changed since it was selected stops the repair.
 */
export async function repairActivity({
  canonicalDirectory = defaultStateDirectory(),
  stateDirectory = canonicalDirectory,
  taskId,
  acknowledgeUncertainty,
  createTracker,
  budgetMs,
  save = saveRecordAtomically,
}) {
  if (typeof taskId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(taskId))
    throw new RepairRefused("Repair requires a valid --task-id");
  let acknowledgement;
  if (acknowledgeUncertainty !== undefined) {
    if (
      typeof acknowledgeUncertainty !== "string" ||
      acknowledgeUncertainty.trim() === "" ||
      acknowledgeUncertainty.length > TEXT_LIMIT
    )
      throw new RepairRefused(
        `--acknowledge-uncertainty needs a nonempty note of at most ${TEXT_LIMIT} characters`
      );
    acknowledgement = acknowledgeUncertainty.trim();
  }
  const directory = resolve(stateDirectory);
  // Canonical-only, by physical identity: an unmanaged selection is refused, never replaced by canonical state.
  const scope = await resolveActivityScope({
    stateDirectory: directory,
    canonicalDirectory,
  });
  if (!scope.managed)
    refuse(
      scope.reason === "scope-unverifiable"
        ? `${directory} cannot be verified as the canonical state directory`
        : `${directory} is not the canonical state directory; repair covers the canonical directory only`
    );
  const owner = `repair-${taskId}`;
  const lock = await acquireLease(directory, owner);
  try {
    const statePath = join(directory, `${taskId}.json`);
    const selected = await loadCurrent({ directory, taskId, acknowledgement });
    const selection = JSON.stringify([selected.attempt, selected.source]);
    let reason;
    let mutated = false;
    // The writer identity this repair ran under (when the transport reports one), saved with its diagnostics.
    let repairIdentity;
    const outcome = await synchronizeActivity({
      createTracker: async () => {
        // The saved writer identity is never a rule here: the tracker may be built for the current credential, and
        // `{ tracker, identity }` reports who that was, which is recorded with the repair diagnostics.
        const made = await createTracker({ source: selected.source });
        if (!made) return made;
        const tracker =
          typeof made.readIssueLabels === "function" ? made : made.tracker;
        if (made.identity)
          repairIdentity = {
            mode: made.identity.mode,
            login: made.identity.login ?? null,
          };
        return {
          readIssueLabels: (request) => tracker.readIssueLabels(request),
          addIssueLabel: (request) => {
            mutated = true;
            return tracker.addIssueLabel(request);
          },
          removeIssueLabel: (request) => {
            mutated = true;
            return tracker.removeIssueLabel(request);
          },
        };
      },
      // Fresh local facts before every observation: a failed reload or a changed selection stops the repair.
      loadFacts: async () => {
        try {
          const current = await loadCurrent({
            directory,
            taskId,
            acknowledgement,
          });
          if (JSON.stringify([current.attempt, current.source]) !== selection)
            refuse(`The selection of task ${taskId} changed during repair`);
          return { source: current.source, desired: "absent" };
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
          return null;
        }
      },
      // Bounded bookkeeping only: the latest diagnostic and one event per finished attempt. Lifecycle facts stay.
      record: async (diagnostic) => {
        const state = JSON.parse(await readFile(statePath, "utf8"));
        if (
          state.activity?.attempt !== selected.attempt ||
          !(state.kind === "explore"
            ? exploreResolved(state)
            : TERMINAL_STATUSES.has(state.status))
        )
          throw new Error("the record changed since it was selected");
        state.activity.sync = {
          ...diagnostic,
          attempt: selected.attempt,
          source: "repair",
          ...(repairIdentity ? { writerIdentity: repairIdentity } : {}),
        };
        if (diagnostic.status !== "pending")
          (state.events ??= []).push({
            type: "activity-repair",
            attempt: selected.attempt,
            operation: diagnostic.operation,
            status: diagnostic.status,
            at: diagnostic.at,
            ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
            ...(repairIdentity ? { writerIdentity: repairIdentity } : {}),
            ...(selected.basis ? { basis: selected.basis } : {}),
            ...(selected.acknowledged ? { acknowledgement } : {}),
          });
        await save(statePath, `${JSON.stringify(state, null, 2)}\n`);
      },
      ...(budgetMs ? { budgetMs } : {}),
    });
    if (outcome.status === "skipped") {
      // Nothing was observed or changed unless an earlier pass already applied a delta.
      if (!mutated) refuse(reason ?? outcome.detail ?? "no safe local facts");
      return {
        taskId,
        source: selected.source,
        label: ACTIVITY_LABEL,
        status: "unknown",
        detail: `a fresh local reload stopped the repair after a label change was attempted: ${reason ?? "no safe local facts"}`,
      };
    }
    return {
      taskId,
      source: selected.source,
      label: ACTIVITY_LABEL,
      ...outcome,
    };
  } finally {
    await releaseLease(lock, owner);
  }
}

/**
 * The production label tracker for a repair: the same credential rule as a run (`FACTORY_WRITER_TOKEN`, otherwise
 * the operator's `gh` login, never argv or saved state). Unlike a later publication, the current credential mode and
 * login need not match the identity saved with the execution (a token may have changed since): the writer identity
 * used now is returned as `identity` and recorded in the repair diagnostics, never enforced against the saved one.
 */
export async function createRepairTracker({
  source,
  env = process.env,
  gh = createGhRunner(),
}) {
  const credential = credentialToken(env[WRITER_TOKEN_ENV]);
  const identity = await resolveWriterIdentity({ credential, gh });
  return {
    tracker: createGhTracker({ repo: source.repo, credential, gh }),
    identity,
  };
}

export const REPAIR_USAGE =
  'Usage: node coordinator/cli.mjs repair-activity --task-id <id> [--acknowledge-uncertainty "<what you inspected>"] [--state-dir <canonical path>]';

function parseRepairArguments(args) {
  const names = {
    "--task-id": "taskId",
    "--state-dir": "stateDirectory",
    "--acknowledge-uncertainty": "acknowledgeUncertainty",
  };
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const name = names[args[i]];
    if (!name || options[name] !== undefined || args[i + 1] === undefined)
      throw new Error(REPAIR_USAGE);
    options[name] = args[++i];
  }
  if (options.taskId === undefined) throw new Error(REPAIR_USAGE);
  return options;
}

export async function runRepairActivityCommand(args, dependencies = {}) {
  let options;
  try {
    options = parseRepairArguments(args);
  } catch {
    console.error(REPAIR_USAGE);
    return 2;
  }
  try {
    const outcome = await repairActivity({
      createTracker: createRepairTracker,
      ...options,
      ...dependencies,
    });
    console.log(
      JSON.stringify(
        {
          ...outcome,
          note:
            outcome.status === "confirmed" || outcome.status === "unchanged"
              ? "Only the canonical activity label was observed or changed. Label absence is not proof that work stopped, and nothing else (outcome, report, state, lease) was touched."
              : "The label may or may not have changed; no lifecycle fact was changed. Run repair-activity again later: it reloads current records and labels.",
        },
        null,
        2
      )
    );
    return outcome.status === "confirmed" || outcome.status === "unchanged"
      ? 0
      : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
