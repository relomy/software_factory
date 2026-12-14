// The runner's private diagnostics: the directory, the name of every file the runner writes there, and the writes.
// A setup record becomes the event line, then the stdout, stderr and metadata files of a finished command, named by
// one prefix. Private to `coordinator/sandcastle-runner.ts`.
import { join } from "node:path";
import {
  appendPrivate,
  ensurePrivateDirectory,
  writePrivate,
} from "../private-files.ts";

// What the setup runner reports for one command; the runner writes it out whole.
interface SetupRecord {
  scope: string;
  attempt: number;
  commandIndex: number;
  event: string;
  stdout: string;
  stderr: string;
  stderrAvailable: boolean;
  [key: string]: unknown;
}

// What names the files: the private directory, the task and the run.
interface Naming {
  diagnosticsDirectory: string;
  task: { id: string };
  runId: string | undefined;
}

export type Diagnostics = ReturnType<typeof createDiagnostics>;

const padded = (count: number, width: number) =>
  String(count).padStart(width, "0");

export function createDiagnostics({
  diagnosticsDirectory: directory,
  task: { id },
  runId,
}: Naming) {
  const runSegment = runId ?? "untracked";
  const attempt = (phase: string, count: number) => `${id}-${phase}-${count}`;
  return {
    async write(name: string, contents: string) {
      writePrivate(join(directory, name), contents);
    },
    writeSetupRecord: (record: SetupRecord) =>
      writeSetupRecord(directory, id, runId, record),
    // An agent phase attempt's model log, resumed-turn log and boundary record, as paths.
    phaseFiles: (phase: string, count: number) => ({
      logPath: join(directory, `${attempt(phase, count)}.log`),
      continuationLogPath: join(
        directory,
        `${attempt(phase, count)}-continuation.log`,
      ),
      correctionLogPath: join(
        directory,
        `${attempt(phase, count)}-correction.log`,
      ),
      preflightPath: join(
        directory,
        `${id}-${phase}-attempt-${padded(count, 3)}-preflight.json`,
      ),
    }),
    modelError: (phase: string, count: number) =>
      `${attempt(phase, count)}-model-error.txt`,
    nativeError: (phase: string, count: number) =>
      `${attempt(phase, count)}-native-error.txt`,
    // One check's files in a checks attempt; check diagnostics carry no task ID.
    checkFiles: (
      baseline: boolean | undefined,
      number: number,
      check: string,
    ) => {
      const prefix = `check-${baseline ? "baseline-" : ""}attempt-${padded(number, 3)}-${check}`;
      return {
        stdout: `${prefix}.stdout`,
        stderr: `${prefix}.stderr`,
        error: `${prefix}.error.json`,
      };
    },
    sandcastleIgnore: `${id}-sandcastle-ignore-run-${runSegment}.json`,
    sandboxHooks: `${id}-sandbox-hooks-run-${runSegment}.json`,
  };
}

function writeSetupRecord(
  directory: string,
  taskId: string,
  runId: string | undefined,
  record: SetupRecord,
) {
  ensurePrivateDirectory(directory);
  const runSegment = runId ?? "untracked";
  const prefix = `${taskId}-setup-${record.scope}-run-${runSegment}-pid-${process.pid}-attempt-${padded(record.attempt, 3)}-command-${padded(record.commandIndex, 2)}`;
  const eventPath = join(directory, `${prefix}.events.jsonl`);
  const event = {
    taskId,
    runId,
    coordinatorPid: process.pid,
    ...record,
  };
  appendPrivate(eventPath, `${JSON.stringify(event)}\n`);
  if (record.event !== "finished") return;

  const stdout = `${prefix}.stdout`;
  const stderr = `${prefix}.stderr`;
  const metadata = `${prefix}.json`;
  writePrivate(join(directory, stdout), record.stdout);
  if (record.stderrAvailable) {
    writePrivate(join(directory, stderr), record.stderr);
  }
  writePrivate(
    join(directory, metadata),
    `${JSON.stringify(
      {
        ...event,
        stdout: undefined,
        stderr: undefined,
        stdoutDiagnostic: stdout,
        stderrDiagnostic: record.stderrAvailable ? stderr : "unavailable",
      },
      null,
      2,
    )}\n`,
  );
}
