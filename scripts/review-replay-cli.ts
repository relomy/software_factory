// The review replay harness (docs/coordinator/review-replay.md). `replay` runs the review command on each readable
// manifest entry and saves a report; `compare` prints the difference between two saved reports. The model run is
// not unit-tested: the pure parts are in review-replay.ts.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  compareReports,
  entryFromRun,
  formatComparison,
  parseManifest,
  parseReport,
  type ManifestEntry,
  type ReplayEntry,
  type ReplayOptions,
  type ReplayReport,
} from "./review-replay.ts";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const coordinatorRoot = resolve(here, "..");
const defaultManifest = join(here, "review-replay-manifest.json");

const USAGE = `usage:
  node scripts/review-replay-cli.ts replay --out <report.json> [--checkout <owner/name>=<path>]...
      [--provider <p>] [--model <m>] [--prompt-revision <git ref>] [--manifest <file>] [--runner <r>]
  node scripts/review-replay-cli.ts compare <baseline.json> <candidate.json>`;

interface ReplayArguments {
  out: string;
  checkouts: Map<string, string>;
  provider: string | null;
  model: string | null;
  promptRevision: string | null;
  manifest: string;
  runner: string;
}

function parseReplayArguments(args: string[]): ReplayArguments {
  const parsed: ReplayArguments = {
    out: "",
    checkouts: new Map(),
    provider: null,
    model: null,
    promptRevision: null,
    manifest: defaultManifest,
    runner: "sandcastle",
  };
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!value || value.startsWith("--"))
      throw new Error(`${String(flag)} requires a value\n${USAGE}`);
    if (flag === "--out") parsed.out = value;
    else if (flag === "--provider") parsed.provider = value;
    else if (flag === "--model") parsed.model = value;
    else if (flag === "--prompt-revision") parsed.promptRevision = value;
    else if (flag === "--manifest") parsed.manifest = value;
    else if (flag === "--runner") parsed.runner = value;
    else if (flag === "--checkout") {
      const [repository, path] = value.split("=");
      if (!repository || !path)
        throw new Error(`--checkout wants <owner/name>=<path>\n${USAGE}`);
      parsed.checkouts.set(repository, path);
    } else throw new Error(`Unknown option: ${String(flag)}\n${USAGE}`);
  }
  if (!parsed.out) throw new Error(`--out is required\n${USAGE}`);
  return parsed;
}

async function git(cwd: string, ...args: string[]) {
  return (await run("git", ["-C", cwd, ...args])).stdout.trim();
}

// The prompts the review uses are the ones in the coordinator checkout this harness runs from, so a prompt revision
// is that checkout's commit. A requested ref must be that commit: check it out first, then replay.
async function resolvePromptRevision(requested: string | null) {
  const head = await git(coordinatorRoot, "rev-parse", "HEAD");
  if (requested === null) return head;
  const wanted = await git(
    coordinatorRoot,
    "rev-parse",
    `${requested}^{commit}`,
  );
  if (wanted !== head)
    throw new Error(
      `--prompt-revision ${requested} is ${wanted}, but the coordinator checkout is at ${head}: check out the revision first`,
    );
  return head;
}

// A pull request the harness cannot read is skipped, never an error.
async function inaccessible(
  entry: ManifestEntry,
  checkout: string | undefined,
) {
  if (!checkout) return "not accessible: no --checkout for this repository";
  try {
    await run("gh", [
      "pr",
      "view",
      String(entry.number),
      "--repo",
      entry.repository,
      "--json",
      "number",
    ]);
  } catch {
    return "not accessible";
  }
  return null;
}

function spawnReview(args: string[]) {
  return new Promise<{ code: number | null; stdout: string }>((done) => {
    const child = spawn("node", args, {
      cwd: coordinatorRoot,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (code) => done({ code, stdout }));
  });
}

// The CLI prints one JSON summary (coordinator/README.md "Ended-run output"); a refusal prints only an error.
function summaryOf(stdout: string): Record<string, unknown> | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function replayOne(
  entry: ManifestEntry,
  checkout: string,
  options: ReplayArguments,
): Promise<ReplayEntry> {
  const base = {
    repository: entry.repository,
    number: entry.number,
    toCheck: [],
    commands: null,
    seconds: null,
  };
  const stateDirectory = await mkdtemp(join(tmpdir(), "review-replay-"));
  const args = [
    "coordinator/cli.ts",
    "--review-pr",
    String(entry.number),
    "--repo",
    checkout,
    "--runner",
    options.runner,
    "--state-dir",
    stateDirectory,
    ...(options.provider ? ["--provider", options.provider] : []),
    ...(options.model ? ["--model", options.model] : []),
  ];
  const started = Date.now();
  const { stdout } = await spawnReview(args);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const printed = summaryOf(stdout);
  const { taskId, runId, runRecord } = (printed ?? {}) as Record<
    string,
    string | undefined
  >;
  if (!taskId || !runId)
    return {
      ...base,
      status: "failed",
      skipReason: `review refused or crashed: ${stdout.trim().slice(0, 200) || "no output"}`,
      seconds,
      defects: entry.defects.map(({ id }) => ({
        id,
        result: "not-matched",
        matchedText: null,
      })),
    };
  const summary: unknown = JSON.parse(
    await readFile(
      join(stateDirectory, "diagnostics", taskId, `run-summary-${runId}.json`),
      "utf8",
    ),
  );
  const record = (printed?.runRecord ?? runRecord) as
    | { review?: unknown }
    | undefined;
  return entryFromRun({
    repository: entry.repository,
    number: entry.number,
    defects: entry.defects,
    summary,
    runRecordReview: record?.review ?? "unknown",
    seconds,
  });
}

// One manifest entry: skipped when not accessible, otherwise replayed.
async function replayEntry(
  entry: ManifestEntry,
  options: ReplayArguments,
): Promise<ReplayEntry> {
  const checkout = options.checkouts.get(entry.repository);
  const name = `${entry.repository}#${entry.number}`;
  const reason = await inaccessible(entry, checkout);
  if (reason || !checkout) {
    console.log(
      `skipped: not accessible: ${name}${reason ? ` (${reason})` : ""}`,
    );
    return {
      repository: entry.repository,
      number: entry.number,
      status: "skipped",
      skipReason: reason ?? "not accessible",
      toCheck: [],
      commands: null,
      seconds: null,
      defects: [],
    };
  }
  console.log(`replaying ${name}`);
  const done = await replayOne(entry, checkout, options);
  console.log(
    `  ${done.status}: ${done.findings?.submitted ?? 0} findings, ${done.commands ?? "?"} commands, ${done.seconds ?? "?"} s`,
  );
  return done;
}

async function replay(args: string[]) {
  const options = parseReplayArguments(args);
  const manifest = parseManifest(await readFile(options.manifest, "utf8"));
  const promptRevision = await resolvePromptRevision(options.promptRevision);
  // One review at a time: each takes the state directory's lease and a model session.
  const entries = await manifest.pullRequests.reduce<Promise<ReplayEntry[]>>(
    async (done, entry) => [...(await done), await replayEntry(entry, options)],
    Promise.resolve([]),
  );
  const reportOptions: ReplayOptions = {
    provider: options.provider,
    model: options.model,
    promptRevision,
  };
  const report: ReplayReport = {
    schemaVersion: 1,
    kind: "review-replay-report",
    createdAt: new Date().toISOString(),
    options: reportOptions,
    entries,
  };
  await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`report: ${options.out}`);
}

async function compare(args: string[]) {
  const [baselinePath, candidatePath] = args;
  if (args.length !== 2 || !baselinePath || !candidatePath)
    throw new Error(USAGE);
  const [baseline, candidate] = await Promise.all(
    [baselinePath, candidatePath].map(async (path) =>
      parseReport(await readFile(path, "utf8")),
    ),
  );
  if (!baseline || !candidate) throw new Error(USAGE);
  console.log(formatComparison(compareReports(baseline, candidate)));
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "replay") await replay(rest);
    else if (command === "compare") await compare(rest);
    else throw new Error(USAGE);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
