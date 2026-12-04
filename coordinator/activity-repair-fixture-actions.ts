// The actions the `activity-repair*.test.ts` and `activity-abandonment*.test.ts` files share: run a repair of `task-a`
// in a canonical directory, check that a path exists, rewrite a saved record and find its operator abandonment. Not a
// test file.
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repairActivity } from "./activity-repair.ts";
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

export const abandonEvent = <Event extends { type?: unknown }>(state: {
  events: Event[];
}) => state.events.find((event) => event.type === "operator-abandoned");
