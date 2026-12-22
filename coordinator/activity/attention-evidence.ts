// Who set `agent:needs-attention` on a pull request, read from the saved records of this state directory. Private to
// `coordinator/activity.ts`.
//
// The label says "a factory run on this item needs you", and the App account sets it for every operation, so GitHub's
// label event cannot tell an `update-branch` run from a Review. The activity tracker saves each label change it makes
// with the run that made it (`activity.attentionSync`: operation, status, time; earlier attempts in
// `activityHistory`), so the records say which run changed the label last. The writer is `synchronizeActivity`
// (`activity/synchronisation.ts`); `status: "confirmed"` is a change it made and verified, `"unchanged"` a label that
// was already as wanted.
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ActivityTarget } from "./activity-target.ts";
import { savedActivityTarget } from "./activity-target.ts";

interface LabelEvent {
  operation?: unknown;
  status?: unknown;
  at?: unknown;
}

/** One saved record, as far as the label evidence reads it. */
interface EvidenceRecord {
  kind?: unknown;
  activity?: { attentionSync?: LabelEvent | null } | null;
  activityHistory?: unknown;
}

type Attempt = { attentionSync?: LabelEvent | null } | null | undefined;

const isEvent = (value: unknown): value is LabelEvent =>
  typeof value === "object" && value !== null;

function attentionEvents(record: EvidenceRecord) {
  const history: Attempt[] = Array.isArray(record.activityHistory)
    ? (record.activityHistory as Attempt[])
    : [];
  return [...history, record.activity]
    .map((attempt) => attempt?.attentionSync)
    .filter(isEvent);
}

/**
 * Whether the label on `target` was last put there by an `update-branch` run, so that a later `update-branch` run
 * that succeeds may remove it. The label changes of every record about the target are read in the order they
 * happened:
 *
 * - an `update-branch` run that added the label (`confirmed`) makes it theirs;
 * - an `update-branch` run that found it already there, or whose change was not confirmed, changes nothing;
 * - anything else touches it, so it is no longer theirs: any other run's change of any status (a Review that cleared
 *   or set it, or tried to), and an `update-branch` run's removal. A person's later addition leaves no record, but
 *   the label can only have been added by hand after the label was removed, and every removal is a record.
 *
 * With no record, an older record that saved no label evidence, an unreadable record or a record whose time cannot be
 * read, there is no evidence, and the answer is no.
 */
export async function updateBranchSetAttention({
  stateDirectory,
  target,
  selectedTaskId,
}: {
  stateDirectory: string;
  target: ActivityTarget;
  /** The run asking: its own record is not evidence about the past. */
  selectedTaskId: string;
}) {
  const events: { at: number; updateBranch: boolean; event: LabelEvent }[] = [];
  for (const name of await readdir(stateDirectory)) {
    if (!name.endsWith(".json") || name === `${selectedTaskId}.json`) continue;
    let record: EvidenceRecord & { taskId?: unknown };
    try {
      record = JSON.parse(
        // oxlint-disable-next-line eslint/no-await-in-loop -- Read the records one at a time, as admission does.
        await readFile(join(stateDirectory, name), "utf8"),
      ) as typeof record;
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record))
      continue;
    if (record.taskId !== basename(name, ".json")) continue;
    const labelled = savedActivityTarget(record as never);
    if (labelled?.repo !== target.repo || labelled.number !== target.number)
      continue;
    for (const event of attentionEvents(record)) {
      const at = typeof event.at === "string" ? Date.parse(event.at) : NaN;
      // An event with no readable time cannot be placed, so nothing after it can be trusted.
      if (!Number.isFinite(at)) return false;
      events.push({ at, updateBranch: record.kind === "update-branch", event });
    }
  }
  // At the same moment the other run counts as later, so a tie never lends a label to `update-branch`.
  events.sort(
    (a, b) => a.at - b.at || Number(b.updateBranch) - Number(a.updateBranch),
  );
  let theirs = false;
  for (const { updateBranch, event } of events) {
    if (updateBranch && event.operation === "add") {
      if (event.status === "confirmed") theirs = true;
    } else theirs = false;
  }
  return theirs;
}
