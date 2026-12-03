// The actions the `activity-repair*.test.ts` files share: run a repair of `task-a` in a canonical directory, check
// that a path exists and rewrite a saved record. Not a test file.
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repairActivity } from "./activity-repair.mjs";
import type {
  FakeTracker,
  SavedRepairRecord,
} from "./activity-repair-typed-fixtures.ts";

/** What a test may override in a repair request; `tracker` is what `createTracker` returns. */
interface RepairOverrides extends Partial<
  Parameters<typeof repairActivity>[0]
> {
  tracker?: FakeTracker;
}

export const repair = (canonical: string, overrides: RepairOverrides = {}) =>
  repairActivity({
    stateDirectory: canonical,
    canonicalDirectory: canonical,
    taskId: "task-a",
    createTracker: () => overrides.tracker,
    ...overrides,
  });

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

export const mutate = async (
  directory: string,
  id: string,
  change: (state: SavedRepairRecord) => unknown
) => {
  const path = join(directory, `${id}.json`);
  const state = JSON.parse(await readFile(path, "utf8")) as SavedRepairRecord;
  const replaced = change(state);
  await writeFile(
    path,
    typeof replaced === "string" ? replaced : JSON.stringify(replaced ?? state)
  );
};
