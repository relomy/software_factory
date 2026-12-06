import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "smol-toml";
import {
  githubSlugPattern,
  lockedGitHubOrigin,
  writeSetupGitConfig,
} from "./locked-git-origins.ts";
import { isSandboxReadable } from "./writer-session.ts";

const slug = new RegExp(`^${githubSlugPattern}$`);
const consumerOrigin = new RegExp(
  `^(?:https://github\\.com/|ssh://git@github\\.com/|git@github\\.com:)(${githubSlugPattern})(?:\\.git)?$`,
  "i"
);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
class PrivateGitSetupError extends Error {
  constructor(reason: string) {
    super(`Factory private Git setup: ${reason}`);
  }
}

const setupError = (reason: string) => new PrivateGitSetupError(reason);
async function readPrivateFile(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid?.()
    )
      throw setupError("grant files must be owner-only regular files");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

type Request = {
  cwd: string;
  revision: string;
  signal?: AbortSignal;
  sandboxRoots?: string[];
};
type LockedInput = {
  origin: string;
  commit: string;
  credential: string;
  grant: string;
};
type GitOptions = {
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  timeout: number;
  maxBuffer: number;
};

export function privateGitSetup({
  sourcePath,
  directory,
  executeGit,
  writerToken,
  grantsDirectory = join(homedir(), ".config/software-factory/setup-git"),
}: {
  sourcePath: string;
  directory: string;
  executeGit: (args: string[], options: GitOptions) => Promise<string>;
  grantsDirectory?: string;
  writerToken?: string;
}) {
  return async ({ cwd, revision, signal, sandboxRoots = [] }: Request) => {
    const env: GitOptions["env"] = {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const options = {
      env,
      signal,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    };
    let settings: unknown;
    try {
      const stat = await lstat(grantsDirectory);
      if (
        !stat.isDirectory() ||
        stat.mode & 0o077 ||
        stat.uid !== process.getuid?.()
      )
        throw setupError("grant directory must be owner-only");
      settings = JSON.parse(
        await readPrivateFile(join(grantsDirectory, "grants.json"))
      );
    } catch (error) {
      if (error instanceof PrivateGitSetupError) throw error;
      if (record(error) && error.code === "ENOENT") return;
      throw setupError("could not read the operator's setup-git/grants.json");
    }
    if (!record(settings)) throw setupError("invalid grants.json");
    const sourceOrigin = await executeGit(
      ["config", "--local", "--get", "remote.origin.url"],
      { ...options, cwd: sourcePath }
    ).then(
      (stdout) => stdout.trim(),
      () => ""
    );
    const consumer = consumerOrigin.exec(sourceOrigin)?.[1]?.toLowerCase();
    if (!consumer || !Object.hasOwn(settings, consumer)) return;
    const grants = settings[consumer];
    if (!record(grants)) throw setupError(`invalid grants for ${consumer}`);

    const grantPath = await realpath(grantsDirectory);
    if (await isSandboxReadable(grantPath, [...sandboxRoots, cwd, sourcePath]))
      throw setupError(
        `grant storage for ${consumer} is readable by a sandbox`
      );

    const tree = await executeGit(["ls-tree", revision, "--", "uv.lock"], {
      ...options,
      cwd,
    }).then(
      (stdout) => stdout,
      () => {
        throw setupError(`cannot inspect uv.lock for ${consumer}`);
      }
    );
    if (!tree) return;
    const blob = /^100644 blob ([a-f0-9]{40})\tuv\.lock\n$/.exec(tree)?.[1];
    if (!blob)
      throw setupError(
        `uv.lock must be a regular tracked file for ${consumer}`
      );
    let lock: unknown;
    try {
      const stdout = await executeGit(["cat-file", "blob", blob], {
        ...options,
        cwd,
      });
      lock = parse(stdout);
    } catch {
      throw setupError(`cannot read uv.lock for ${consumer}`);
    }
    if (!record(lock) || !Array.isArray(lock.package))
      throw setupError(`invalid uv.lock for ${consumer}`);
    const requests = new Map<string, LockedInput>();
    const lockedUrls = new Set<string>();
    for (const pkg of lock.package as unknown[]) {
      if (
        !record(pkg) ||
        typeof pkg.name !== "string" ||
        !record(pkg.source) ||
        !Object.hasOwn(pkg.source, "git")
      )
        continue;
      if (typeof pkg.source.git === "string") lockedUrls.add(pkg.source.git);
      if (!Object.hasOwn(grants, pkg.name)) continue;
      const grant = grants[pkg.name];
      if (
        !record(grant) ||
        typeof grant.upstream !== "string" ||
        !slug.test(grant.upstream) ||
        typeof grant.credential !== "string" ||
        !/^[a-zA-Z0-9_-]+$/.test(grant.credential)
      )
        throw setupError(`invalid upstream grant for ${consumer}`);
      const label = `${consumer} → ${grant.upstream}`;
      const [, requestedOrigin, upstream, commit] =
        typeof pkg.source.git === "string"
          ? (lockedGitHubOrigin.exec(pkg.source.git) ?? [])
          : [];
      if (
        !requestedOrigin ||
        upstream?.toLowerCase() !== grant.upstream ||
        /\/\.{1,2}$/u.test(requestedOrigin) ||
        !commit
      )
        throw setupError(
          `unapproved upstream or invalid locked commit for ${label}`
        );
      const origin = new URL(requestedOrigin).href;
      const existing = requests.get(origin);
      if (existing && existing.commit !== commit.toLowerCase())
        throw setupError(`conflicting locked commits for ${label}`);
      requests.set(origin, {
        origin,
        commit: commit.toLowerCase(),
        credential: grant.credential,
        grant: label,
      });
    }
    if (!requests.size) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const prepared = await realpath(await mkdtemp(join(directory, "git-")));
    const gitConfig = join(prepared, "gitconfig");
    const preparedGit = (args: string[], failure: string, gitEnv = env) =>
      executeGit(args, { ...options, cwd: prepared, env: gitEnv }).catch(() => {
        signal?.throwIfAborted();
        throw setupError(failure);
      });
    try {
      const prepare = async (request: LockedInput, index: number) => {
        // Each repo is independent. Its sole ref advertises the locked commit to uv.
        const bare = join(prepared, `input-${index}.git`);
        const bareArgs = ["--git-dir", bare];
        const token = await readPrivateFile(
          join(grantsDirectory, `${request.credential}.token`)
        ).then(
          (value) => value.trim(),
          (error: unknown) => {
            if (error instanceof PrivateGitSetupError) throw error;
            throw setupError(
              `cannot read the setup credential for ${request.grant}`
            );
          }
        );
        if (!/^github_pat_[A-Za-z0-9_]+$/.test(token))
          throw setupError(`invalid setup credential for ${request.grant}`);
        if (
          [
            writerToken,
            process.env.FACTORY_WRITER_TOKEN?.trim(),
            process.env.GH_TOKEN,
            process.env.GITHUB_TOKEN,
          ].includes(token)
        )
          throw setupError(
            `setup credential must differ from the GitHub writer credential for ${request.grant}`
          );
        await preparedGit(
          ["init", "--bare", "--initial-branch=prepared", "--template=", bare],
          `cannot initialize the prepared repository for ${request.grant}`
        );
        await preparedGit(
          [
            ...bareArgs,
            "-c",
            "http.followRedirects=false",
            "-c",
            "credential.helper=",
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            request.origin,
            `${request.commit}:refs/heads/prepared`,
          ],
          `cannot fetch the locked commit for ${request.grant}. Check the repository-scoped read grant, expiry and commit availability.`,
          {
            ...env,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `http.${request.origin}.extraHeader`,
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          }
        );
        const verificationFailure = `cannot verify the prepared commit for ${request.grant}`;
        const stdout = await preparedGit(
          [...bareArgs, "rev-parse", "refs/heads/prepared^{commit}"],
          verificationFailure
        );
        if (stdout.trim() !== request.commit)
          throw setupError(verificationFailure);
        return pathToFileURL(bare).href;
      };
      const destinations = new Map<string, string>();
      for (const [index, request] of [...requests.values()].entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Prepare inputs in lockfile order.
        destinations.set(request.origin, await prepare(request, index));
      }
      await writeSetupGitConfig(gitConfig, lockedUrls, destinations, (args) =>
        preparedGit(
          args,
          `cannot configure the prepared inputs for ${consumer}`
        )
      );
      return {
        directory: prepared,
        gitConfig,
        gitOrigins: [...requests.keys()],
        cleanup: () => rm(prepared, { recursive: true, force: true }),
      };
    } catch (error) {
      await rm(prepared, { recursive: true, force: true });
      throw error;
    }
  };
}
