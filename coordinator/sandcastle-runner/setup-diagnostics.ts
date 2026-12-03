// How a setup record becomes diagnostic files: the event line, then the stdout, stderr and metadata files of a
// finished command, named by one prefix. Private to `coordinator/sandcastle-runner.mjs`.
import { join } from "node:path";
import {
  appendPrivate,
  ensurePrivateDirectory,
  writePrivate,
} from "../private-files.mjs";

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

// The runner members `writeSetupDiagnostic` reads; the runner class satisfies this structurally.
interface SetupDiagnosticsRunner {
  task: { id: string };
  runId: string | undefined;
  diagnosticsDirectory: string;
}

export function writeSetupDiagnostic(
  runner: SetupDiagnosticsRunner,
  record: SetupRecord
) {
  ensurePrivateDirectory(runner.diagnosticsDirectory);
  const runSegment = runner.runId ?? "untracked";
  const prefix = `${runner.task.id}-setup-${record.scope}-run-${runSegment}-pid-${process.pid}-attempt-${String(record.attempt).padStart(3, "0")}-command-${String(record.commandIndex).padStart(2, "0")}`;
  const eventPath = join(runner.diagnosticsDirectory, `${prefix}.events.jsonl`);
  const event = {
    taskId: runner.task.id,
    runId: runner.runId,
    coordinatorPid: process.pid,
    ...record,
  };
  appendPrivate(eventPath, `${JSON.stringify(event)}\n`);
  if (record.event !== "finished") return;

  const stdout = `${prefix}.stdout`;
  const stderr = `${prefix}.stderr`;
  const metadata = `${prefix}.json`;
  writePrivate(join(runner.diagnosticsDirectory, stdout), record.stdout);
  if (record.stderrAvailable) {
    writePrivate(join(runner.diagnosticsDirectory, stderr), record.stderr);
  }
  writePrivate(
    join(runner.diagnosticsDirectory, metadata),
    `${JSON.stringify(
      {
        ...event,
        stdout: undefined,
        stderr: undefined,
        stdoutDiagnostic: stdout,
        stderrDiagnostic: record.stderrAvailable ? stderr : "unavailable",
      },
      null,
      2
    )}\n`
  );
}
