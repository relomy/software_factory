// Publishing the retained screenshots of a review: one long-lived orphan branch, `pr-screenshots`, with one
// `pr-<number>/<run-id>/` folder per run, so the review comment can embed the images through
// `blob/<commit>/...?raw=true` links. The links name the pushed commit, never the branch, so a later publish cannot
// change an earlier comment. Written from a temporary repository, so no checkout of the run is touched. A rejected
// push is retried on the new tip and never forced; a run publishes the branch only for an allowlisted repository's
// mock-fixture screenshots (ADR 0014). Nothing prunes it. Private to `coordinator/publication.ts` through
// `git-publisher.ts`.

import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitResult } from "./guarded-git.ts";

export const SCREENSHOT_BRANCH = "pr-screenshots";
const MAX_ATTEMPTS = 4;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.png$/u;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export interface ScreenshotFile {
  name: string;
  path: string;
}

type Run = (args: [string, ...string[]], cwd?: string) => Promise<GitResult>;

export function screenshotUrl(
  repo: string,
  sha: string,
  pullNumber: number,
  runId: string,
  name: string,
) {
  return `https://github.com/${repo}/blob/${sha}/pr-${pullNumber}/${runId}/${name}?raw=true`;
}

/**
 * Writes `files` to the `pr-<number>/<run-id>/` folder of `destination`'s `pr-screenshots` branch, replacing only that
 * folder, and reads the pushed tree back. Returns the pushed commit and the embed URL of each file, in order.
 * `codeCommit` is the commit the screenshots were taken at, recorded in the commit message.
 */
export async function publishScreenshots({
  run,
  destination,
  repo,
  pullNumber,
  files,
  runId,
  codeCommit,
  beforePush,
}: {
  run: Run;
  destination: string;
  repo: string | undefined;
  pullNumber: number | undefined;
  files: ScreenshotFile[];
  runId: string;
  codeCommit?: string;
  beforePush?: () => void | Promise<void>;
}) {
  if (!repo || !SLUG.test(repo))
    throw new Error("The GitHub repository of the publication is not known");
  if (!Number.isInteger(pullNumber) || (pullNumber as number) < 1)
    throw new Error("The pull request has no number");
  if (!RUN_ID.test(runId)) throw new Error(`Run id is not safe: ${runId}`);
  if (files.length === 0) throw new Error("There are no screenshots");
  for (const { name } of files)
    if (!SAFE_NAME.test(name))
      throw new Error(`Screenshot name is not safe: ${name}`);
  const folder = `pr-${pullNumber}/${runId}`;
  const scratch = await mkdtemp(join(tmpdir(), "factory-screenshots-"));
  try {
    await run(["init", "-q", "--initial-branch=scratch", scratch], scratch);
    const git = (...args: [string, ...string[]]) => run(args, scratch);
    let tip = "";
    for (let attempt = 1; ; attempt++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each attempt starts from the tip the last one lost to.
      tip = await recreate(
        git,
        destination,
        folder,
        files,
        scratch,
        pullNumber as number,
        runId,
        codeCommit,
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
      await beforePush?.();
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
        await git(
          "push",
          "--no-verify",
          destination,
          `${tip}:refs/heads/${SCREENSHOT_BRANCH}`,
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
        await verify(git, destination, folder, files);
        break;
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS) throw error;
      }
    }
    return {
      branch: SCREENSHOT_BRANCH,
      folder,
      commit: tip,
      urls: files.map(({ name }) =>
        screenshotUrl(repo, tip, pullNumber as number, runId, name),
      ),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// A commit on the remote tip (or a root commit when there is no branch yet) whose `folder` holds exactly `files`.
async function recreate(
  git: (...args: [string, ...string[]]) => Promise<GitResult>,
  destination: string,
  folder: string,
  files: ScreenshotFile[],
  scratch: string,
  pullNumber: number,
  runId: string,
  codeCommit: string | undefined,
) {
  const remote = (
    await git("ls-remote", destination, `refs/heads/${SCREENSHOT_BRANCH}`)
  ).stdout
    .trim()
    .split(/\s+/u)[0];
  await git("read-tree", "--empty");
  if (remote) {
    await git(
      "fetch",
      destination,
      `refs/heads/${SCREENSHOT_BRANCH}`,
      "--quiet",
    );
    await git("read-tree", remote);
    await git("rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", folder);
  }
  await rm(join(scratch, folder), { recursive: true, force: true });
  await mkdir(join(scratch, folder), { recursive: true });
  for (const { name, path } of files) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
    await copyFile(path, join(scratch, folder, name));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
    await git("add", "--", `${folder}/${name}`);
  }
  const tree = (await git("write-tree")).stdout.trim();
  const subject = `Screenshots of pull request ${pullNumber}, run ${runId}`;
  const message = codeCommit
    ? `${subject}\n\nCode commit: ${codeCommit}`
    : subject;
  const commit = await git(
    "-c",
    "user.name=software-factory",
    "-c",
    "user.email=software-factory@users.noreply.github.com",
    "-c",
    "commit.gpgsign=false",
    "commit-tree",
    tree,
    ...(remote ? ["-p", remote] : []),
    "-m",
    message,
  );
  return commit.stdout.trim();
}

// The pushed branch holds, for each file, the bytes that were sent.
async function verify(
  git: (...args: [string, ...string[]]) => Promise<GitResult>,
  destination: string,
  folder: string,
  files: ScreenshotFile[],
) {
  const remote = (
    await git("ls-remote", destination, `refs/heads/${SCREENSHOT_BRANCH}`)
  ).stdout
    .trim()
    .split(/\s+/u)[0];
  if (!remote)
    throw new Error("The screenshot branch is missing after the push");
  await git("fetch", destination, `refs/heads/${SCREENSHOT_BRANCH}`, "--quiet");
  const tree = (await git("ls-tree", "-r", remote, "--", `${folder}/`)).stdout;
  for (const { name, path } of files) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential by nature.
    const local = (await git("hash-object", "--", path)).stdout.trim();
    if (
      !tree
        .split("\n")
        .some((line) => line.includes(`${local}\t${folder}/${name}`))
    )
      throw new Error(`${name} did not arrive on the screenshot branch`);
  }
}
