// The review replay harness (docs/coordinator/review-replay.md). `replay` runs the review command on each readable
// manifest entry and saves a report; `compare` prints the difference between two saved reports. The model run is
// not unit-tested: the pure parts are in review-replay.ts.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  compareReports,
  endedRunSummary,
  entryFromSummaryText,
  formatComparison,
  parseReplayArguments,
  replayBodyOf,
  replayReport,
  parseReport,
  replayReviewArguments,
  unreplayedEntry,
  USAGE,
  type ReplayArguments,
  type ReplayEntry,
} from "./review-replay.ts";
import {
  parseManifest,
  type ManifestEntry,
} from "./review-replay-manifest-parser.ts";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const coordinatorRoot = resolve(here, "..");
const defaultManifest = join(here, "review-replay-manifest.json");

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

// Why a pull request is not replayed, or null: no checkout for its repository. A merged or closed pull request is
// replayed too: `review --replay` reads its head from GitHub.
function notReplayed(checkout: string | undefined) {
  return checkout ? null : "not accessible: no --checkout for this repository";
}

type StartReview = typeof spawnReview;

function spawnReview(args: string[]) {
  return new Promise<{
    code: number | null;
    stdout: string;
    /** What the review wrote to its error output, which is also passed on to this process's. */
    stderr?: string;
  }>((done) => {
    const child = spawn("node", args, {
      cwd: coordinatorRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

/** Runs `use` with a state directory for one pull request's review. Without `keepState` it is a temporary directory,
 * removed afterwards. With it, the directory is `<keepState>/<owner>__<repo>-<n>` (a GitHub owner name cannot contain `_`, so the first `__` is unambiguous and two
 * repositories never share a name) and stays; one that already exists is
 * refused, so a kept run is never mixed with an older one. */
export async function withStateDirectory<T>(
  entry: { repository: string; number: number },
  keepState: string | null,
  use: (stateDirectory: string) => Promise<T>,
): Promise<T> {
  if (keepState === null) {
    const stateDirectory = await mkdtemp(join(tmpdir(), "review-replay-"));
    try {
      return await use(stateDirectory);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  }
  const stateDirectory = keptStateDirectory(keepState, entry);
  await mkdir(keepState, { recursive: true, mode: 0o700 });
  try {
    await mkdir(stateDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(alreadyExists(stateDirectory), { cause: error });
    throw error;
  }
  return use(stateDirectory);
}

const alreadyExists = (directory: string) =>
  `--keep-state: ${directory} already exists: remove it or choose another directory`;

export function keptStateDirectory(
  keepState: string,
  { repository, number }: { repository: string; number: number },
) {
  return join(resolve(keepState), `${repository.replace("/", "__")}-${number}`);
}

async function replayOne(
  entry: ManifestEntry,
  checkout: string,
  options: ReplayArguments,
  startReview: StartReview,
): Promise<ReplayEntry> {
  return withStateDirectory(
    entry,
    options.keepState,
    async (stateDirectory) => {
      if (options.keepState !== null)
        console.log(`  keeping state: ${stateDirectory}`);
      const started = Date.now();
      const { stdout, stderr } = await startReview(
        replayReviewArguments({
          number: entry.number,
          head: entry.head,
          checkout,
          stateDirectory,
          options,
        }),
      );
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      const body = replayBodyOf(stderr ?? "");
      const printed = endedRunSummary(stdout);
      const { taskId, runId, runRecord } = (printed ?? {}) as Record<
        string,
        string | undefined
      >;
      if (!taskId || !runId)
        return unreplayedEntry({
          ...entry,
          body,
          seconds,
          status: "failed",
          reason: `review refused or crashed: ${stdout.trim().slice(0, 200) || "no output"}`,
        });
      const summaryText = await readFile(
        join(
          stateDirectory,
          "diagnostics",
          taskId,
          `run-summary-${runId}.json`,
        ),
        "utf8",
      ).catch(() => null);
      const record = (printed?.runRecord ?? runRecord) as
        | { review?: unknown }
        | undefined;
      return entryFromSummaryText({
        ...entry,
        body,
        summaryText,
        runRecordReview: record?.review ?? "unknown",
        seconds,
      });
    },
  );
}

const couldNotRun = ({ defects }: ReplayEntry) => {
  const count = defects.filter(
    ({ result }) => result === "could-not-run",
  ).length;
  return count ? `, ${count} could not run` : "";
};

// One manifest entry: skipped when it has no checkout, otherwise replayed.
async function replayEntry(
  entry: ManifestEntry,
  options: ReplayArguments,
  startReview: StartReview,
): Promise<ReplayEntry> {
  const checkout = options.checkouts.get(entry.repository);
  const name = `${entry.repository}#${entry.number}`;
  const reason = notReplayed(checkout);
  if (reason || !checkout) {
    console.log(`skipped: ${reason ?? "not accessible"}: ${name}`);
    return unreplayedEntry({
      ...entry,
      seconds: null,
      status: "skipped",
      reason: reason ?? "not accessible",
    });
  }
  console.log(`replaying ${name}`);
  const done = await replayOne(entry, checkout, options, startReview);
  console.log(
    `  ${done.status}: ${done.findings?.submitted ?? 0} findings, ${done.commands ?? "?"} commands, ${done.seconds ?? "?"} s${done.skipReason ? ` (${done.skipReason})` : ""}${couldNotRun(done)}`,
  );
  return done;
}

/** Refuses, before any review starts, a kept state directory that already exists for a pull request to be replayed,
 * so the earlier pull requests' model runs are not spent first. */
export function assertKeptStateFree(
  options: ReplayArguments,
  entries: readonly ManifestEntry[],
) {
  if (options.keepState === null) return;
  for (const entry of entries)
    if (
      options.checkouts.has(entry.repository) &&
      existsSync(keptStateDirectory(options.keepState, entry))
    )
      throw new Error(
        alreadyExists(keptStateDirectory(options.keepState, entry)),
      );
}

export async function replay(
  args: string[],
  startReview: StartReview = spawnReview,
) {
  const options = parseReplayArguments(args);
  const manifest = parseManifest(
    await readFile(options.manifest ?? defaultManifest, "utf8"),
  );
  const promptRevision = await resolvePromptRevision(options.promptRevision);
  assertKeptStateFree(options, manifest.pullRequests);
  // One review at a time: each takes the state directory's lease and a model session.
  const entries = await manifest.pullRequests.reduce<Promise<ReplayEntry[]>>(
    async (done, entry) => [
      ...(await done),
      await replayEntry(entry, options, startReview),
    ],
    Promise.resolve([]),
  );
  const report = replayReport({
    options,
    promptRevision,
    createdAt: new Date().toISOString(),
    entries,
  });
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
  console.log(
    formatComparison(compareReports(baseline, candidate), [
      ["baseline", baseline.note],
      ["candidate", candidate.note],
    ]),
  );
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
