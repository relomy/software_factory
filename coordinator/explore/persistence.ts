// Persistence setup of an Explore run: the saved state file, the private draft and evidence directories and the report
// renderers. Private to `coordinator/explore.ts`.
import { join } from "node:path";
import { ensurePrivateDirectory } from "../private-files.ts";
import { saveRecordAtomicallySync } from "../save-record.ts";
import { createExploreReports } from "./report.ts";

interface ExplorePersistenceState {
  writerIdentity?: unknown;
  modelObservations?: unknown[];
  linkedContext: unknown;
  experimentalEvidence?: string;
  explorePromptNote?: string;
  draftDirectory?: string;
  evidenceDirectory?: string;
}

interface ExplorePersistenceOptions {
  modelSelection?: { provider: string; model: string } | null;
  modelSelectionSource?: string;
}

interface ExplorePersistenceInputs {
  state: ExplorePersistenceState;
  options: ExplorePersistenceOptions;
  directory: string;
  id: string;
  head: string;
}

export function createExplorePersistence({
  state,
  options,
  directory,
  id,
  head,
}: ExplorePersistenceInputs) {
  const save = () => {
    ensurePrivateDirectory(directory);
    saveRecordAtomicallySync(
      join(directory, `${id}.json`),
      `${JSON.stringify(state, null, 2)}\n`,
    );
  };
  // Individual immutable milestone files survive interruption and sandbox disposal.
  // Ignore incomplete/invalid/newer drafts rather than losing the last usable one.
  const draftDirectory = join(directory, "runtime", id, "explore-drafts");
  ensurePrivateDirectory(draftDirectory);
  state.draftDirectory = draftDirectory;
  const evidenceDirectory = join(directory, "runtime", id, "explore-evidence");
  ensurePrivateDirectory(evidenceDirectory);
  state.evidenceDirectory = evidenceDirectory;
  const { retainExperiments, renderReport, renderDeadlineReport } =
    createExploreReports({
      state,
      options,
      directory,
      id,
      head,
      evidenceDirectory,
    });
  return {
    save,
    draftDirectory,
    evidenceDirectory,
    retainExperiments,
    renderReport,
    renderDeadlineReport,
  };
}
