// Label repair: under the directory lease, reconcile the activity and attention labels of one safely ended execution
// with its saved outcome, and record bounded diagnostics. Lifecycle facts are never changed (ADR 0007).
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ACTIVITY_LABEL,
  ATTENTION_LABEL,
  normalizeCreatedTracker,
  recordResolved,
  resolveActivityScope,
  synchronizeActivity,
} from "../activity.ts";
import { defaultStateDirectory } from "../engine.ts";
import { acquireLease, releaseLease } from "../lease.mjs";
import { OPERATOR_TEXT_LIMIT, TASK_ID } from "../execution-run.ts";
import { saveRecordAtomically } from "../save-record.ts";
import { RepairRefused, loadCurrent, refuse } from "./repair-eligibility.ts";

/** The source issue of the selected execution, as eligibility returns it. */
type SourceIssue = Awaited<ReturnType<typeof loadCurrent>>["source"];

/** What a `createTracker` may hand back: a bare tracker, or `{ tracker, identity }`. */
type MadeTracker = Parameters<typeof normalizeCreatedTracker>[0];

/** The writer identity a transport built for this repair reports. */
interface WriterIdentity {
  mode: string;
  login: string | null;
}

/** What `repairActivity` takes: the selection, the operator's note, and the injected transport and save. */
interface RepairRequest {
  canonicalDirectory?: string;
  stateDirectory?: string;
  taskId?: string;
  acknowledgeUncertainty?: string;
  createTracker: (request: {
    source: SourceIssue;
  }) => MadeTracker | Promise<MadeTracker>;
  budgetMs?: number;
  save?: (path: string, contents: string) => Promise<void>;
}

/** One saved repair event. */
interface RepairEvent {
  type: string;
  label?: string;
  attempt: string;
  operation: string;
  status: string;
  at: string;
  detail?: string;
  writerIdentity?: WriterIdentity;
  basis?: string;
  acknowledgement?: string;
}

/** The saved record as the repair diagnostics reread it. */
interface RepairedRecord {
  status?: string;
  kind?: string;
  activity?: { attempt?: unknown; sync?: unknown; attentionSync?: unknown };
  events?: RepairEvent[];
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
}: RepairRequest) {
  if (typeof taskId !== "string" || !TASK_ID.test(taskId))
    throw new RepairRefused("Repair requires a valid --task-id");
  let acknowledgement: string | undefined;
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
    let reason: string | undefined;
    let mutated = false;
    // The writer identity this repair ran under (when the transport reports one), saved with its diagnostics.
    let repairIdentity: WriterIdentity | undefined;
    let trackerPromise: Promise<MadeTracker> | undefined;
    const synchronize = (
      label: string,
      desired: "present" | "absent",
      field: "sync" | "attentionSync"
    ) =>
      synchronizeActivity({
        label,
        createTracker: async ({ signal }: { signal?: AbortSignal } = {}) => {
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
            readIssueLabels: (request) => tracker!.readIssueLabels(request),
            addIssueLabel: (request) => {
              mutated = true;
              return tracker!.addIssueLabel(request);
            },
            removeIssueLabel: (request) => {
              mutated = true;
              return tracker!.removeIssueLabel(request);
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
          const state = JSON.parse(
            await readFile(statePath, "utf8")
          ) as RepairedRecord;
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
