// The uv a run uses (ADR 0022): the target repository's `required-version` at the starting commit decides. No pin or
// one the host's uv satisfies keeps the host's uv; any other pin gets the newest release that satisfies it, provisioned
// into a version-keyed host directory beside `browser-tools` and put first on the `PATH` of every sandbox. A copy is
// built in a staging directory and renamed into place only when complete and read-only, so an interrupted or failed
// download leaves nothing a later run would use.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse } from "smol-toml";
import { errorMessageText } from "./error-output.ts";

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const COPY_PREFIX = "uv-";

/** Runs a command and returns its stdout; rejects when it fails. */
export type UvCommand = (
  file: string,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal },
) => Promise<string>;

export interface UvSelection {
  /** The directory to put first on `PATH`; absent when the host's uv is used. */
  binDirectory?: string;
  /** The selected uv's version; absent when the repository pins nothing and the host has no uv. */
  version?: string;
  provisioned: boolean;
}

const defaultCommand: UvCommand = async (file, args, { cwd, signal }) =>
  (
    await execFileAsync(file, args, {
      cwd,
      signal,
      encoding: "utf8",
      timeout: COMMAND_TIMEOUT_MS,
    })
  ).stdout;

export function defaultUvToolsRoot(home = homedir()) {
  return join(home, ".local", "share", "software-factory", "uv-tools");
}

type Release = number[];

function release(text: string): Release | undefined {
  return /^\d+(\.\d+)*$/u.test(text) ? text.split(".").map(Number) : undefined;
}

function compare(left: Release, right: Release) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

// One PEP 440 clause over release segments (uv's versions have no pre- or post-release parts). Source: PEP 440,
// "Version specifiers" (https://peps.python.org/pep-0440/#version-specifiers), for the operators, `.*` prefix matching
// and the compatible-release rule of `~=`. uv reads `required-version` as such a specifier set:
// https://docs.astral.sh/uv/reference/settings/#required-version
function clauseHolds(version: Release, clause: string) {
  const match = /^(===|==|!=|~=|>=|<=|>|<)\s*(\d+(?:\.\d+)*)(\.\*)?$/u.exec(
    clause.trim(),
  );
  if (!match) throw new Error(`cannot read the specifier "${clause.trim()}"`);
  const operator = match[1];
  const wanted = release(match[2]!)!;
  const wildcard = match[3] !== undefined;
  const prefix = (length: number) =>
    compare(version.slice(0, length), wanted.slice(0, length)) === 0 &&
    version.length >= length;
  if (wildcard) {
    if (operator === "==") return prefix(wanted.length);
    if (operator === "!=") return !prefix(wanted.length);
    throw new Error(`cannot read the specifier "${clause.trim()}"`);
  }
  const order = compare(version, wanted);
  switch (operator) {
    case "==":
    case "===":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">=":
      return order >= 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case "<":
      return order < 0;
    default: {
      // `~=X.Y.Z` is `>=X.Y.Z, ==X.Y.*`; `~=X.Y` is `>=X.Y, ==X.*`.
      if (wanted.length < 2)
        throw new Error(`cannot read the specifier "${clause.trim()}"`);
      return order >= 0 && prefix(wanted.length - 1);
    }
  }
}

/** Whether `version` satisfies the PEP 440 specifier set `pin`, such as `>=0.13.5,<0.14`. Throws on a specifier it cannot read. */
export function satisfiesPin(version: string, pin: string) {
  const parsed = release(version);
  if (!parsed) throw new Error(`cannot read the version "${version}"`);
  return pin.split(",").every((clause) => clauseHolds(parsed, clause));
}

/**
 * The `required-version` a repository's files declare: `uv.toml` wins over `[tool.uv]` in `pyproject.toml`, as in uv.
 * Source: uv's documentation, "Settings: required-version" (https://docs.astral.sh/uv/reference/settings/#required-version),
 * a top-level key in `uv.toml` and under `[tool.uv]` in `pyproject.toml`; and "Configuration files"
 * (https://docs.astral.sh/uv/concepts/configuration-files/), where `uv.toml` takes precedence over `pyproject.toml`.
 */
export function uvPinFrom(files: {
  "uv.toml"?: string;
  "pyproject.toml"?: string;
}) {
  const field = (table: unknown) => {
    const value = (table as { "required-version"?: unknown } | undefined)?.[
      "required-version"
    ];
    return typeof value === "string" ? value : undefined;
  };
  if (files["uv.toml"] !== undefined) return field(parse(files["uv.toml"]));
  if (files["pyproject.toml"] === undefined) return undefined;
  const tool = (parse(files["pyproject.toml"]) as { tool?: { uv?: unknown } })
    .tool;
  return field(tool?.uv);
}

// The version in `uv --version` output, `uv <release> (<build details>)`: uv 0.14.0 on this host printed
// `uv 0.14.0 (Homebrew 2026-12-17 aarch64-apple-darwin)`, and the fixtures in `uv-tools.test.ts` copy that shape.
// Source: uv CLI reference, the `--version` flag (https://docs.astral.sh/uv/reference/cli/#uv).
function versionOf(output: string) {
  return /^uv (\d+(?:\.\d+)*)/u.exec(output.trim())?.[1];
}

async function versionAt(
  command: string,
  run: UvCommand,
  signal?: AbortSignal,
) {
  const version = versionOf(await run(command, ["--version"], { signal }));
  if (!version) throw new Error(`${command} --version printed no version`);
  return version;
}

async function makeReadOnly(path: string) {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) return;
  if (entry.isDirectory())
    await Promise.all(
      (await readdir(path)).map((name) => makeReadOnly(join(path, name))),
    );
  await chmod(path, entry.mode & 0o555);
}

/** Makes a tree writable again, so it can be removed. */
export async function makeWritable(path: string) {
  const entry = await lstat(path).catch(() => undefined);
  if (!entry || entry.isSymbolicLink()) return;
  await chmod(path, entry.mode | 0o200);
  if (entry.isDirectory())
    await Promise.all(
      (await readdir(path)).map((name) => makeWritable(join(path, name))),
    );
}

// The completed copies whose uv still reports a version the pin accepts, newest first.
async function reusableCopies(
  root: string,
  pin: string,
  run: UvCommand,
  signal?: AbortSignal,
) {
  if (!existsSync(root)) return [];
  const found: { version: string; binDirectory: string }[] = [];
  for (const name of readdirSync(root)) {
    const binDirectory = join(root, name, "bin");
    const executable = join(binDirectory, "uv");
    if (!name.startsWith(COPY_PREFIX) || !existsSync(executable)) continue;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Few copies; each is probed in turn.
      const version = await versionAt(executable, run, signal);
      if (satisfiesPin(version, pin)) found.push({ version, binDirectory });
    } catch {
      // A copy that does not run or report a version is not used.
    }
  }
  return found.sort((a, b) =>
    compare(release(b.version)!, release(a.version)!),
  );
}

async function provision(
  root: string,
  pin: string,
  hostUv: string,
  run: UvCommand,
  signal?: AbortSignal,
) {
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, ".staging-"));
  try {
    await run(
      hostUv,
      [
        "pip",
        "install",
        "--no-config",
        "--only-binary",
        ":all:",
        "--target",
        staging,
        `uv${pin}`,
      ],
      { cwd: staging, signal },
    );
    const version = await versionAt(join(staging, "bin", "uv"), run, signal);
    if (!satisfiesPin(version, pin))
      throw new Error(`the download was uv ${version}, which the pin rejects`);
    const final = join(root, `${COPY_PREFIX}${version}`);
    if (!existsSync(final)) {
      await makeReadOnly(staging);
      try {
        await rename(staging, final);
      } catch (error) {
        // A run that began at the same time put the same version there first. A copy only appears by this rename, so
        // it is complete and ours is surplus.
        if (!existsSync(final)) throw error;
        await makeWritable(staging);
      }
    }
    return { version, binDirectory: join(final, "bin") };
  } catch (error) {
    await makeWritable(staging);
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Chooses the uv for a run from the repository's pin at the starting commit, checking the choice against the pin
 * before returning. Throws an environment error naming the pin, the host's uv version and the cause when no matching
 * uv can be provided.
 */
export async function selectUv({
  pin,
  repository,
  root = defaultUvToolsRoot(),
  hostUv = "uv",
  run = defaultCommand,
  signal,
}: {
  pin: string | undefined;
  repository?: string;
  root?: string;
  hostUv?: string;
  run?: UvCommand;
  signal?: AbortSignal;
}): Promise<UvSelection> {
  const host = await versionAt(hostUv, run, signal).then(
    (version) => ({ version }),
    (error: unknown) => ({ error: errorMessageText(error) }),
  );
  if (pin === undefined)
    return {
      version: "version" in host ? host.version : undefined,
      provisioned: false,
    };
  const hostVersion =
    "version" in host ? `uv ${host.version}` : `not available (${host.error})`;
  const fail = (cause: string) =>
    new Error(
      `uv environment error: ${repository ?? "the repository"} pins uv ${pin}, the host's uv is ${hostVersion}, and no matching uv could be provided: ${cause}`,
    );
  try {
    if ("version" in host && satisfiesPin(host.version, pin))
      return { version: host.version, provisioned: false };
    const [reusable] = await reusableCopies(root, pin, run, signal);
    if (reusable) return { ...reusable, provisioned: true };
    if (!("version" in host))
      throw new Error("provisioning needs a working uv on the host");
    return {
      ...(await provision(root, pin, hostUv, run, signal)),
      provisioned: true,
    };
  } catch (error) {
    throw fail(errorMessageText(error));
  }
}

/** The `PATH` a sandbox opens with: the selected uv's directory, when it is not the host's, then the rest. */
export function pathWithUv(selection: UvSelection | undefined, path: string) {
  return selection?.binDirectory ? `${selection.binDirectory}:${path}` : path;
}

/**
 * Selects the uv for a run from the pin the starting commit declares. `show` returns a file of that commit, or
 * `undefined` when the commit has no such file at the repository root.
 */
export async function selectUvAtCommit({
  show,
  ...options
}: {
  show: (name: "uv.toml" | "pyproject.toml") => string | undefined;
} & Omit<Parameters<typeof selectUv>[0], "pin">) {
  const pin = uvPinFrom({
    "uv.toml": show("uv.toml"),
    "pyproject.toml": show("pyproject.toml"),
  });
  return selectUv({ ...options, pin });
}

/**
 * `show` for a Git repository: the file at the root of `commit`, or `undefined` when it has none. Only a missing file
 * is "no file": a failing git (an unknown commit, a broken repository) throws rather than reading as "no pin".
 */
export function gitShow(
  git: (args: string[]) => string,
  commit: string,
): (name: string) => string | undefined {
  return (name) => {
    if (!git(["ls-tree", "--name-only", commit, "--", name]).trim())
      return undefined;
    return git(["show", `${commit}:${name}`]);
  };
}
