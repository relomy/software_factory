// The checks a task workspace must pass once its sandboxes are open: the expected head, a clean worktree and no
// provider configuration in the sandbox environment. A failure closes the workspace. Private to
// `coordinator/sandcastle-runner.ts`; only the task workspace calls it.
import { DISALLOWED_PROVIDER_ENV } from "../provider-credentials.ts";

// Sandcastle 0.14.2 and later put the sandbox's own private temporary directory in `CLAUDE_CODE_TMPDIR`. It is a path,
// not provider configuration, and the agent turn overrides it, so only the other names are refused here.
const SANDCASTLE_DEFAULT_ENV = new Set(["CLAUDE_CODE_TMPDIR"]);
const SANDBOX_DISALLOWED_ENV = DISALLOWED_PROVIDER_ENV.filter(
  (name) => !SANDCASTLE_DEFAULT_ENV.has(name),
);

// What the checks read and, on failure, close.
interface OpenedWorkspace {
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  exec: (command: string) => Promise<{ stdout: string }>;
  close: (options: { discard: boolean }) => Promise<unknown>;
}

interface Expectation {
  signal: AbortSignal | undefined;
  expectedHead: string | undefined;
  // A reopened run repository's workspace, which is never cleaned, reset or discarded.
  reopened: boolean;
  setupCommands: number;
}

export async function checkOpenedWorkspace(
  workspace: OpenedWorkspace,
  { signal, expectedHead, reopened, setupCommands }: Expectation,
) {
  // Sandcastle keeps a dirty worktree and its branch on close; set when they are of no further use.
  let discardOnClose = false;
  try {
    signal?.throwIfAborted();
    const actualHead = await workspace.readHead();
    if (actualHead !== expectedHead) {
      throw new Error(
        `Sandcastle worktree started at ${actualHead}, expected ${expectedHead}`,
      );
    }
    const dirty = await workspace.readWorkingTreeStatus();
    if (dirty && reopened)
      // A reopened run workspace holds work from before the interruption: never clean, reset or discard it.
      throw new Error(
        `The run repository's task workspace has uncommitted or untracked work, which is retained untouched:\n${dirty}`,
      );
    if (dirty && setupCommands > 0) {
      // Setup output must be ignored before a new run can use this repository.
      discardOnClose = true;
      throw new Error(
        `Setup left uncommitted changes in the new worktree; the setup output must be gitignored:\n${dirty}`,
      );
    }
    if (dirty) throw new Error("New Sandcastle worktree is not clean");
    const envResult = await workspace.exec(
      `node -e 'process.stdout.write(JSON.stringify(${JSON.stringify(SANDBOX_DISALLOWED_ENV)}.filter((key)=>Boolean(process.env[key]))) )'`,
    );
    const presentKeys = parseJson(
      envResult.stdout,
      "sandbox API-key preflight",
    );
    if (!Array.isArray(presentKeys) || presentKeys.length > 0) {
      throw new Error(
        "Sandbox environment contains disallowed provider configuration",
      );
    }
  } catch (error) {
    try {
      await workspace.close({ discard: discardOnClose });
    } catch (closeError) {
      (error as { closeError?: string }).closeError = String(closeError);
    }
    throw error;
  }
}

// The parse error stays as `cause`; the message does not repeat it.
function parseJson(text: string, description: string, where = ""): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`${description} did not contain valid JSON${where}`, {
      cause,
    });
  }
}
