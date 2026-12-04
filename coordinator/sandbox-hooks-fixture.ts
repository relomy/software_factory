// The sandbox-hooks tests' source repository and task worktree, and the generated hooks they copy. Shared by
// sandbox-hooks.test.ts and sandbox-hooks-unavailable.test.ts, which import test-git-env.ts first.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { provisionSandboxHooks } from "./sandbox-hooks.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const run = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8", env: gitChildEnv() }
  ).trim();
export const git = (cwd: string, ...args: string[]) => run(cwd, ...args);

// `provisionSandboxHooks` is untyped JavaScript whose outcomes do not share their fields; the tests read each
// field as `unknown`.
export type HooksOutcome = Record<string, unknown>;

interface FixtureOptions {
  ignore?: string;
  files?: Record<string, string>;
  hooksPath?: string;
}

// A source repository (`.gitignore` as given, plus tracked `files`) and a task worktree on a branch of it.

export async function fixture({
  ignore = "",
  files = {},
  hooksPath,
}: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "factory-sandbox-hooks-"));
  const source = join(root, "source");
  createScratchRepo(source);
  await writeFile(join(source, ".gitignore"), ignore);
  for (const [path, contents] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(join(source, path), contents, { mode: 0o755 });
  }
  run(source, "add", ".");
  run(source, "commit", "--quiet", "-m", "seed");
  if (hooksPath) run(source, "config", "core.hooksPath", hooksPath);
  const worktree = join(root, "worktree");
  run(source, "worktree", "add", "--quiet", "-b", "task", worktree);
  return {
    root,
    source,
    worktree,
    provision: (): Promise<HooksOutcome> =>
      provisionSandboxHooks({
        sourcePath: source,
        worktreePath: worktree,
        git,
      }),
  };
}

export async function generatedHooks(
  source: string,
  directory: string,
  files: Record<string, string>
) {
  for (const [name, contents] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, directory), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(join(source, directory, name), contents, { mode: 0o755 });
  }
}

export const shims = {
  h: '#!/usr/bin/env sh\ns="$(dirname "$(dirname "$0")")/$(basename "$0")"\nexec sh -e "$s" "$@"\n',
  "pre-commit": '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n',
  ".gitignore": "*\n",
};
