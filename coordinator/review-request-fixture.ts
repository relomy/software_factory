// Shared fixture of the `review --pr` tests: a checkout whose origin resolves to o/r, a saved implementation run record
// with its publication, injected writers and phase runner, the CLI run with captured output, and the refusal check.
// HOME points at the fixture while a test runs, so the canonical directory is the fixture's. Not a test file.
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { runMarker } from "./publication.ts";
import { fakeTracker } from "./activity-fixtures.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import type { FakeTracker } from "./activity-typed-fixtures.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { Writers } from "./execution-inputs.ts";
import type { CreateWriters } from "./review-admission.ts";

export const SAVED_ID = "impl-1";
export const PR_URL = "https://github.com/o/r/pull/7";

// What a CLI run threw, as the tests match it: the message of an error, otherwise nothing.
export const thrownMessage = (out: CliLines) =>
  out.thrown instanceof Error ? out.thrown.message : "";

export async function commitFile(
  repository: string,
  name: string,
  contents: string,
  message: string,
) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

// Every file under a directory with its content digest (empty directories included), keyed by relative path.
export async function snapshot(
  directory: string,
  prefix = "",
): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const key = `${prefix}${name}`;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    if ((await stat(path)).isDirectory()) {
      entries[`${key}/`] = "dir";
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      Object.assign(entries, await snapshot(path, `${key}/`));
    } else
      entries[key] = createHash("sha256")
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        .update(await readFile(path))
        .digest("hex");
  }
  return entries;
}

/** The saved implementation run record; a refusal test deletes or changes its publication facts. */
export interface SavedRecord {
  taskId: string;
  status: string;
  sourceAssociation: { repo: string; issue: number };
  publication: {
    branch?: string;
    commit: string;
    startingCommit: string;
    pullRequest: { number?: number; url?: string; draft: boolean };
  };
}

export const savedRecord = (head: string, overrides = {}): SavedRecord => ({
  taskId: SAVED_ID,
  status: "human-review",
  sourceAssociation: { repo: "o/r", issue: 12 },
  publication: {
    branch: `factory/${SAVED_ID}`,
    commit: head,
    startingCommit: head,
    pullRequest: { number: 7, url: PR_URL, draft: true },
  },
  ...overrides,
});

// `record: null` saves nothing; `record(head)` builds the saved implementation record; `pr` overrides the pull request.
/** The saved record to write (`null` saves none), pull request overrides and other records of the canonical directory. */
export interface ReviewRequestOptions {
  record?: ((head: string) => unknown) | null;
  pr?: Record<string, unknown>;
  extraRecords?: Record<string, unknown>;
}

// The injected dependencies. `createWriters` is a method, so both a call without options and the diagnostics test's
// writers, which take their options, fit.
export interface ReviewRequestDeps extends MainDependencies {
  createWriters(options?: Parameters<CreateWriters>[0]): Promise<Writers>;
}

/** What each test body receives: the checkout and its remote, the fakes and what they saw, and the CLI arguments. */
export interface ReviewRequestFixture {
  root: string;
  repository: string;
  remote: string;
  prHead: string;
  tracker: FakeTracker;
  created: unknown[];
  /** The conversations the review request locked, by number. */
  locked: number[];
  phases: string[];
  deps: ReviewRequestDeps;
  canonical: string;
  args: (...extra: string[]) => string[];
}

export async function withReviewRequest(
  {
    record = savedRecord,
    pr = {},
    extraRecords = {},
  }: ReviewRequestOptions = {},
  body: (fixture: ReviewRequestFixture) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-review-request-")),
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    const repository = join(root, "repo");
    // The origin path ends in github.com/o/r.git so the checkout's repository resolves to o/r while staying local.
    const remote = join(root, "github.com", "o", "r.git");
    await mkdir(join(root, "github.com", "o"), { recursive: true });
    createScratchRepo(remote, { bare: true });
    createScratchRepo(repository);
    git(repository, "remote", "add", "origin", remote);
    await commitFile(
      repository,
      ".factory.json",
      JSON.stringify({ checks: ["base"] }),
      "base",
    );
    git(repository, "push", "-q", "origin", "main");
    git(repository, "checkout", "-q", "-b", `factory/${SAVED_ID}`);
    const prHead = await commitFile(repository, "pr.txt", "pr", "pr head");
    git(repository, "push", "-q", "origin", `factory/${SAVED_ID}`);
    git(repository, "checkout", "-q", "main");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });

    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator",
    );
    await mkdir(canonical, { recursive: true });
    if (record)
      await writeFile(
        join(canonical, `${SAVED_ID}.json`),
        JSON.stringify(record(prHead)),
      );
    for (const [name, contents] of Object.entries(extraRecords))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(join(canonical, name), JSON.stringify(contents));
    // Retained work and a report of the saved run: a review request must leave both untouched.
    await mkdir(join(canonical, "runtime", SAVED_ID), { recursive: true });
    await writeFile(join(canonical, "runtime", SAVED_ID, "kept.txt"), "kept");
    await writeFile(join(canonical, `${SAVED_ID}.report.md`), "saved report");

    const tracker: FakeTracker = fakeTracker();
    const pullRequest = {
      number: 7,
      url: PR_URL,
      draft: true,
      state: "open",
      branch: `factory/${SAVED_ID}`,
      head: prHead,
      baseBranch: "main",
      crossRepository: false,
      author: { login: "operator", association: "OWNER" },
      body: `Summary\n\n${runMarker(SAVED_ID)}\nCloses #999\n`,
      ...pr,
    };
    const locked: number[] = [];
    const writeTracker = {
      ...tracker,
      getPullRequest: async () => pullRequest,
      lockConversation: async ({ number }: { number: number }) => {
        locked.push(number);
        return "locked" as const;
      },
    };
    const created: unknown[] = [];
    const phases: string[] = [];
    const deps: ReviewRequestDeps = {
      fetchIssue: async () => ({
        title: "Source issue",
        body: "Source request",
      }),
      createWriters: async () => ({
        identity: { mode: "gh-fallback", login: "operator" },
        tracker: writeTracker,
        publication: { git: {}, tracker: writeTracker },
        discussionReader: async () => [],
        report: { local: true },
      }),
      createActivityTracker: async (request) => {
        created.push(request);
        return { tracker, identity: { mode: "gh-fallback", login: "op" } };
      },
      createPhaseRunner: async () => ({
        async run(phase: string) {
          phases.push(phase);
          if (phase === "checks")
            return { result: "failed", findings: ["red"] };
          throw new Error(`unexpected phase ${phase}`);
        },
      }),
    };
    await body({
      root,
      repository,
      remote,
      prHead,
      tracker,
      created,
      locked,
      phases,
      deps,
      canonical,
      args: (...extra: string[]) => [
        "review",
        "--pr",
        "7",
        "--repo",
        repository,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        ...extra,
      ],
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

/** What a CLI run printed, and its exit code or what it threw. */
export interface CliLines {
  out: string[];
  err: string[];
  code?: number;
  thrown?: unknown;
}

export async function runCli(args: string[], deps: ReviewRequestDeps) {
  const lines: CliLines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, deps);
  } catch (caught) {
    lines.thrown = caught;
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

export const reviewRecords = async (canonical: string) =>
  (await readdir(canonical)).filter((name) =>
    /^review-7-.+\.json$/u.test(name),
  );

// The fixture's origin is a local bare repository. This `git` stand-in sends the GitHub URL (and a fetch of `origin`)
// there.
export const gitStandIn = (remote: string) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'fetch' && args.includes('origin'))
  args[args.indexOf('origin')] = ${JSON.stringify(remote)};
if (['push', 'ls-remote'].includes(args[0]) && args.includes('https://github.com/o/r.git'))
  args[args.indexOf('https://github.com/o/r.git')] = ${JSON.stringify(remote)};
const result = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`;
