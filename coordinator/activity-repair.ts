// Explicit repair of a stale activity label for safely ended engine or Explore work.
//
// Canonical-only: it takes the existing directory lease once, freshly reloads the selected and the other recognized
// records, observes the current labels and removes the coordinator-owned label only when everything agrees the
// work ended. It never reruns execution, and it never abandons, resumes, publishes or rewrites an outcome. A
// delayed HTTP effect cannot be fenced: a later fresh repair converges once outstanding effects settle.
import { createActivityTracker } from "./gh.ts";
import { repairActivity } from "./activity-repair/label-repair.ts";

export { repairActivity };

/** What `repairActivity` takes; a caller of the command may replace any of it, the transport included. */
type RepairDependencies = Partial<Parameters<typeof repairActivity>[0]>;

/** The repair options the command line names. */
interface RepairArguments {
  taskId?: string;
  stateDirectory?: string;
  acknowledgeUncertainty?: string;
}

// The production label tracker for a repair is the shared `createActivityTracker`: the same credential rule as a run.
// Unlike a later publication, the current credential mode and login need not match the identity saved with the
// execution (a token may have changed since): the writer identity used now is returned as `identity` and recorded in
// the repair diagnostics, never enforced against the saved one.
const createRepairTracker = ({ source }: { source: { repo: string } }) =>
  createActivityTracker({ repo: source.repo });

export const REPAIR_USAGE =
  'Usage: node coordinator/cli.ts repair-activity --task-id <id> [--acknowledge-uncertainty "<what you inspected>"] [--state-dir <canonical path>] [--unattended --writer-token-file <private file>]';

function parseRepairArguments(args: string[]) {
  const names: Record<string, keyof RepairArguments | undefined> = {
    "--task-id": "taskId",
    "--state-dir": "stateDirectory",
    "--acknowledge-uncertainty": "acknowledgeUncertainty",
  };
  const options: RepairArguments = {};
  // Each flag consumes the next argument as its value.
  const it = args.values();
  for (let flag = it.next(); !flag.done; flag = it.next()) {
    const name = names[flag.value];
    const value = it.next();
    if (!name || options[name] !== undefined || value.done)
      throw new Error(REPAIR_USAGE);
    options[name] = value.value;
  }
  if (options.taskId === undefined) throw new Error(REPAIR_USAGE);
  return options;
}

export async function runRepairActivityCommand(
  args: string[],
  dependencies: RepairDependencies = {}
) {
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
