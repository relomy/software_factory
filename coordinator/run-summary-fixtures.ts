// Shared by the run-summary tests: the summary's read-side shape, a Claude session file and the revision-resolution
// counter. Not a test file.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Entry {
  kind: string;
  attempt: number;
  startedAt: string | null;
  endedAt: string | null;
  incomplete: boolean;
  sessions: string[];
  sessionStatus: string;
  toolCalls: Record<string, number> | null;
  toolCallsUnavailable: string | null;
  modelCommands: { commands: { command: string; exitCode?: number }[] }[];
  usage: { output: number };
  submissions:
    | {
        available: true;
        attempts: {
          session: string;
          submitted: unknown;
          status: string;
          error?: string;
        }[];
      }
    | { available: false; reason: string };
}
export interface View {
  runId: string;
  coordinatorCommit: string;
  coordinatorDirty: boolean | null;
  outcome: { status?: string; terminationReason?: string } | null;
  phases: Entry[];
}

export async function readSummary(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as View;
}

export function phaseAt(summary: View, index: number) {
  const entry = summary.phases[index];
  assert.ok(entry, `phase ${index}`);
  return entry;
}

const line = (record: unknown) => `${JSON.stringify(record)}\n`;

export interface SessionShape {
  /** Distinct `Read` calls; a resumed session repeats the first one. */
  reads: number;
  /** The exit code the one shell command ended with. */
  exit: number;
  /** Output tokens on the assistant turn. */
  output: number;
  /** The structured-output calls the model made, in order; a call with `error` was refused by the schema check. */
  attempts?: { input: unknown; error?: string }[];
}

// A Claude session: one failing shell command, some reads, a structured result and usage on the assistant turn.
export async function writeSession(
  path: string,
  { reads, exit, output, attempts = [{ input: {} }] }: SessionShape = {
    reads: 1,
    exit: 2,
    output: 20,
  },
) {
  await mkdir(dirname(path), { recursive: true });
  const read = (index: number) => ({
    type: "tool_use",
    id: `r${index}`,
    name: "Read",
    input: {},
  });
  await writeFile(
    path,
    [
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          id: "m1",
          usage: {
            input_tokens: 10,
            output_tokens: output,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 40,
          },
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "false" },
            },
            ...Array.from({ length: reads }, (_, index) => read(index)),
            ...attempts.map(({ input }, index) => ({
              type: "tool_use",
              id: `so${index}`,
              name: "StructuredOutput",
              input,
            })),
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: `Exit code ${exit}\nboom`,
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-01-01T00:00:01.500Z",
        message: {
          content: attempts.map(({ error }, index) => ({
            type: "tool_result",
            tool_use_id: `so${index}`,
            is_error: error !== undefined,
            content: error ?? "Structured output provided successfully",
          })),
        },
      },
      // A resumed session repeats an earlier call: it counts once.
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: { id: "m1", content: [read(0)] },
      },
    ]
      .map(line)
      .join(""),
  );
}

// Counts how often the coordinator's own checkout is asked for its revision: a `git` ahead of the real one on PATH
// that logs each `rev-parse HEAD` run from the coordinator directory.
export async function countRevisionResolutions(
  root: string,
  body: () => Promise<void>,
) {
  const bin = join(root, "git-spy");
  const log = join(root, "revision-resolutions.log");
  await mkdir(bin);
  const script = join(bin, "git");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `if [ "$(pwd -P)" = "${await realpath(dirname(fileURLToPath(import.meta.url)))}" ] && [ "$1 $2" = "rev-parse HEAD" ]; then echo x >> "${log}"; fi`,
      `PATH="\${PATH#${bin}:}"`,
      'exec git "$@"',
      "",
    ].join("\n"),
  );
  await chmod(script, 0o755);
  await writeFile(log, "");
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await body();
  } finally {
    process.env.PATH = path;
  }
  return (await readFile(log, "utf8")).split("\n").filter(Boolean).length;
}

// A field the normalizer drops from a submitted result: the summary keeps it.
export const dropped = "not kept by the normalizer";
