// What an Explore run does with the target's `.factory.json` setup, and what it says when the setup cannot be had. The
// policy (ADR 0011, "Explore runs setup"): an Explore run degrades to reading the code only and says why in its
// limitations. It never fails because of setup; only an abort or interrupt ends it.
import { resolve } from "node:path";
import {
  FACTORY_CONFIG_PATH,
  FactoryConfigError,
  gitFileReader,
  loadFactoryConfig,
} from "../factory-config.ts";
import { hostGit } from "../host-git.ts";
import { MAX_CHECK_TEXT, MAX_CHECKS } from "../result-shape.ts";
import { setupFinding, type SetupFailure } from "../sandbox-setup.ts";

// What a degraded run says: the sentence for the report's limitations, and the failed command it could not run, when
// there is one.
export interface SetupNote {
  limitation: string;
  failedCommand?: string;
}

// The setup commands to run, and the note a config that could not be used leaves. A repository without a
// `.factory.json`, or with one that has no setup, has none and no note: Explore behaves as it did before it ran setup.
// Only a config problem or a failed git read is a note; anything else is a bug and propagates.
export async function loadExploreSetup(
  repositoryPath: string,
  commit: string,
): Promise<{ setup: string[]; note?: SetupNote }> {
  const readFileAtCommit = gitFileReader({
    repositoryPath: resolve(repositoryPath),
  });
  let text: string | undefined;
  try {
    text = await readFileAtCommit({ commit, path: FACTORY_CONFIG_PATH });
  } catch {
    return { setup: [], note: configNote("unreadable") };
  }
  if (text === undefined) return { setup: [] };
  try {
    const { setup } = await loadFactoryConfig(
      { commit },
      { readFileAtCommit: async () => text },
    );
    return { setup };
  } catch (error) {
    if (error instanceof FactoryConfigError)
      return { setup: [], note: configNote(error.reason) };
    throw error;
  }
}

// The closed description of why the config could not be used: never the file's text, a field name or a git error.
const CONFIG_REASONS = {
  "invalid-json": "it is not valid JSON",
  "unknown-field": "it names a field the factory does not know",
  invalid: "its setup or checks are not in the form the factory requires",
  unreadable: "it could not be read from the starting revision",
} as const;

function configNote(reason: keyof typeof CONFIG_REASONS): SetupNote {
  return {
    limitation: `The target's ${FACTORY_CONFIG_PATH} could not be used (${CONFIG_REASONS[reason]}), so no setup ran and this run read only: nothing that needs prepared dependencies was run.`,
  };
}

// The note for a setup command that failed in the sandbox.
export function setupFailureNote(failure: SetupFailure): SetupNote {
  return {
    limitation: `The target's setup failed (${setupFinding(failure, { withOutput: false })}), so the workspace was not prepared and this run read only: nothing that needs the prepared dependencies was run.`,
    failedCommand: failure.command,
  };
}

// The note for a host that could not prepare the setup's inputs (the fetch, a grant or credentials). It names none of
// them: those are host details.
export const HOST_PREPARATION_NOTE: SetupNote = {
  limitation:
    "The host could not prepare the target's setup inputs, so no setup ran, the workspace was not prepared and this run read only: nothing that needs prepared dependencies was run.",
};

// `output` with the note appended to its limitations, and its failed command (when it has one and the result carries a
// `checksNotRun` list with room) among the checks not run. `output` itself is not changed.
export function withSetupNote<Output extends Record<string, unknown>>(
  output: Output,
  { limitation, failedCommand }: SetupNote,
): Output {
  const noted: Record<string, unknown> = {
    ...output,
    limitations: `${String(output.limitations ?? "")}\n\n${limitation}`.trim(),
  };
  const checks: unknown = output.checksNotRun;
  if (
    failedCommand !== undefined &&
    Array.isArray(checks) &&
    checks.length < MAX_CHECKS
  )
    noted.checksNotRun = [
      ...(checks as unknown[]),
      {
        kind: "host-command",
        command: failedCommand.slice(0, MAX_CHECK_TEXT),
        settles:
          "Whether the target's setup succeeds, and any reproduction that needs its prepared dependencies",
        question: "What did the setup failure keep this run from checking?",
      },
    ];
  return noted as Output;
}

// Removes the task workspace a failed first runner left in the run repository, so the retry opens a fresh one. The
// task branch stays: the run repository made it, and its saved record names it. The runner's own discard keeps the
// workspace for a run repository, and does nothing when its open failed before it had a handle, so the host removes
// it by the recorded path. Each step tolerates "already gone".
export function discardTaskWorkspace(run: {
  repositoryPath: string;
  taskWorkspace?: string;
}) {
  const git = (...args: string[]) => {
    try {
      hostGit(run.repositoryPath, ...args);
    } catch {
      // Already removed: nothing to do.
    }
  };
  if (run.taskWorkspace)
    git("worktree", "remove", "--force", run.taskWorkspace);
  git("worktree", "prune");
}
