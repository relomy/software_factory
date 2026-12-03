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
  ATTENTION_LABEL,
  normalizeCreatedTracker,
  recordResolved,
  resolveActivityScope,
  synchronizeActivity,
} from "./activity.ts";
import { defaultStateDirectory } from "./engine.ts";
import { acquireLease, releaseLease } from "./lease.mjs";
import { OPERATOR_TEXT_LIMIT, TASK_ID } from "./execution-run.ts";
import { saveRecordAtomically } from "./save-record.ts";
import { createActivityTracker } from "./gh.mjs";
import {
  RepairRefused,
  loadCurrent,
  refuse,
} from "./activity-repair/repair-eligibility.ts";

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
  if (typeof taskId !== "string" || !TASK_ID.test(taskId))
    throw new RepairRefused("Repair requires a valid --task-id");
  let acknowledgement;
  if (acknowledgeUncertainty !== undefined) {
    if (
      typeof acknowledgeUncertainty !== "string" ||
      acknowledgeUncertainty.trim() === "" ||
      acknowledgeUncertainty.length > OPERATOR_TEXT_LIMIT
    )
      throw new RepairRefused(
        `--acknowledge-uncertainty needs a nonempty note of at most ${OPERATOR_TEXT_LIMIT} characters`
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
    let trackerPromise;
    const synchronize = (label, desired, field) =>
      synchronizeActivity({
        label,
        createTracker: async ({ signal } = {}) => {
          // The saved writer identity is never a rule here: the tracker may be built for the current credential, and
          // `{ tracker, identity }` reports who that was, which is recorded with the repair diagnostics.
          const made = normalizeCreatedTracker(
            await (trackerPromise ??= Promise.resolve(
              createTracker({ source: selected.source })
            ))
          );
          if (!made) return undefined;
          const { tracker } = made;
          if (made.identity && !signal?.aborted) repairIdentity = made.identity;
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
            if (
              JSON.stringify([current.attempt, current.source]) !== selection ||
              current.attention !== selected.attention
            )
              refuse(`The selection of task ${taskId} changed during repair`);
            return { source: current.source, desired };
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
            !recordResolved(state)
          )
            throw new Error("the record changed since it was selected");
          state.activity[field] = {
            ...diagnostic,
            attempt: selected.attempt,
            source: "repair",
            ...(repairIdentity ? { writerIdentity: repairIdentity } : {}),
          };
          if (diagnostic.status !== "pending")
            (state.events ??= []).push({
              type: "activity-repair",
              ...(label === ATTENTION_LABEL ? { label } : {}),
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
    let outcome = await synchronize(ACTIVITY_LABEL, "absent", "sync");
    let attention;
    if (
      selected.attention &&
      ["confirmed", "unchanged"].includes(outcome.status)
    ) {
      attention = await synchronize(
        ATTENTION_LABEL,
        selected.attention,
        "attentionSync"
      );
      if (attention.status !== "unchanged") outcome = attention;
    }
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
      ...(attention
        ? {
            attention: {
              label: ATTENTION_LABEL,
              desired: selected.attention,
              ...attention,
            },
          }
        : {}),
    };
  } finally {
    await releaseLease(lock, owner);
  }
}

// The production label tracker for a repair is the shared `createActivityTracker`: the same credential rule as a run.
// Unlike a later publication, the current credential mode and login need not match the identity saved with the
// execution (a token may have changed since): the writer identity used now is returned as `identity` and recorded in
// the repair diagnostics, never enforced against the saved one.
const createRepairTracker = ({ source }) =>
  createActivityTracker({ repo: source.repo });

export const REPAIR_USAGE =
  'Usage: node coordinator/cli.ts repair-activity --task-id <id> [--acknowledge-uncertainty "<what you inspected>"] [--state-dir <canonical path>] [--unattended --writer-token-file <private file>]';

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
              ? "The canonical activity labels were reconciled with the saved outcome. Label absence is not proof that work stopped."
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
