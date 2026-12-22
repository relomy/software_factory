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

// A PEP 440 version in canonical form: a release, then an optional `a`, `b` or `rc` pre-release, `.post` and `.dev` part.
interface Version {
  release: number[];
  pre?: [rank: number, number: number];
  post?: number;
  dev?: number;
}

const VERSION =
  /^(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?(?:\.post(\d+))?(?:\.dev(\d+))?$/u;
const PRE_RANK = { a: 0, b: 1, rc: 2 } as const;

function parseVersion(text: string): Version | undefined {
  const match = VERSION.exec(text);
  if (!match) return undefined;
  return {
    release: match[1]!.split(".").map(Number),
    ...(match[2] !== undefined && {
      pre: [PRE_RANK[match[2] as keyof typeof PRE_RANK], Number(match[3])],
    }),
    ...(match[4] !== undefined && { post: Number(match[4]) }),
    ...(match[5] !== undefined && { dev: Number(match[5]) }),
  };
}

function compareRelease(left: number[], right: number[]) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

// PEP 440 ordering: X.devN < X.aN < X.bN < X.rcN < X < X.postN. A missing part sorts by where it falls in that order.
function compare(left: Version, right: Version) {
  const release = compareRelease(left.release, right.release);
  if (release !== 0) return release;
  const preKey = (version: Version): [number, number] =>
    version.pre ??
    (version.post === undefined && version.dev !== undefined
      ? [-Infinity, 0]
      : [Infinity, 0]);
  const [leftPre, rightPre] = [preKey(left), preKey(right)];
  for (const [l, r] of [
    [leftPre[0], rightPre[0]],
    [leftPre[1], rightPre[1]],
    [left.post ?? -Infinity, right.post ?? -Infinity],
    [left.dev ?? Infinity, right.dev ?? Infinity],
  ] as const)
    if (l !== r) return l < r ? -1 : 1;
  return 0;
}

interface Clause {
  operator: string;
  version: Version;
  wildcard: boolean;
  /** The clause as pip reads it: the operator (`==` for a bare version) then the version. */
  text: string;
}

function parseClause(text: string): Clause {
  const match = /^(===|==|!=|~=|>=|<=|>|<)?\s*([^\s*]+?)(\.\*)?$/u.exec(
    text.trim(),
  );
  const version = match && parseVersion(match[2]!);
  const wildcard = match?.[3] !== undefined;
  // A bare version is `==`, as in uv. `.*` prefix matching takes a plain release and only `==` or `!=`.
  const operator = match?.[1] ?? "==";
  if (
    !match ||
    !version ||
    (wildcard &&
      ((operator !== "==" && operator !== "!=") ||
        version.pre ||
        version.post !== undefined ||
        version.dev !== undefined))
  )
    throw new Error(`cannot read the specifier "${text.trim()}"`);
  return {
    operator,
    version,
    wildcard,
    text: `${operator}${match[2]}${wildcard ? ".*" : ""}`,
  };
}

// The comma-separated clauses of a specifier set. uv tolerates an empty clause, as in `>=0.13.5,<0.15,`.
function clausesOf(pin: string) {
  const clauses = pin
    .split(",")
    .map((clause) => clause.trim())
    .filter(Boolean);
  if (clauses.length === 0)
    throw new Error(`cannot read the specifier "${pin}"`);
  return clauses.map(parseClause);
}

/** The pin as a requirement suffix pip accepts: a bare version made `==`, spaces and an empty clause dropped. */
export function normalisePin(pin: string) {
  return clausesOf(pin)
    .map(({ text }) => text)
    .join(",");
}

// One PEP 440 clause. Source: PEP 440, "Version specifiers" (https://peps.python.org/pep-0440/#version-specifiers), for
// the operators, `.*` prefix matching and the compatible-release rule of `~=`. uv reads `required-version` as such a
// specifier set: https://docs.astral.sh/uv/reference/settings/#required-version
function clauseHolds(
  version: Version,
  { operator, version: wanted, wildcard, text }: Clause,
) {
  const prefix = (length: number) =>
    version.release.length >= length &&
    compareRelease(
      version.release.slice(0, length),
      wanted.release.slice(0, length),
    ) === 0;
  if (wildcard) {
    const held = prefix(wanted.release.length);
    return operator === "==" ? held : !held;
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
      if (wanted.release.length < 2)
        throw new Error(`cannot read the specifier "${text}"`);
      return order >= 0 && prefix(wanted.release.length - 1);
    }
  }
}

/** Whether `version` satisfies the PEP 440 specifier set `pin`, such as `>=0.13.5,<0.14`. Throws on a specifier it cannot read. */
export function satisfiesPin(version: string, pin: string) {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`cannot read the version "${version}"`);
  return clausesOf(pin).every((clause) => clauseHolds(parsed, clause));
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
    compare(parseVersion(b.version)!, parseVersion(a.version)!),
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
        `uv${normalisePin(pin)}`,
      ],
      { cwd: staging, signal },
    );
    const version = await versionAt(join(staging, "bin", "uv"), run, signal);
    if (!satisfiesPin(version, pin))
      throw new Error(`the download was uv ${version}, which the pin rejects`);
    const final = join(root, `${COPY_PREFIX}${version}`);
    // A copy already there that does not run is not one `reusableCopies` would use: it is replaced by the one just
    // verified. One that appears after this check is a concurrent run's completed copy, handled at the rename.
    const broken =
      existsSync(final) &&
      !(await versionAt(join(final, "bin", "uv"), run, signal).then(
        (found) => satisfiesPin(found, pin),
        () => false,
      ));
    if (broken || !existsSync(final)) {
      await makeReadOnly(staging);
      if (broken) {
        await makeWritable(final);
        await rm(final, { recursive: true, force: true });
      }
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
  pin: readPin,
  repository,
  root = defaultUvToolsRoot(),
  hostUv = "uv",
  run = defaultCommand,
  signal,
}: {
  /** The pin, or a function that reads it from the repository's files and throws when they cannot be read. */
  pin: string | undefined | (() => string | undefined);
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
  const hostVersion =
    "version" in host ? `uv ${host.version}` : `not available (${host.error})`;
  let pin: string | undefined;
  try {
    pin = typeof readPin === "function" ? readPin() : readPin;
  } catch (error) {
    throw new Error(
      `uv environment error: the uv pin of ${repository ?? "the repository"} could not be read, the host's uv is ${hostVersion}: ${errorMessageText(error)}`,
      { cause: error },
    );
  }
  if (pin === undefined)
    return {
      version: "version" in host ? host.version : undefined,
      provisioned: false,
    };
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
  const files = {
    "uv.toml": show("uv.toml"),
    "pyproject.toml": show("pyproject.toml"),
  };
  return selectUv({ ...options, pin: () => uvPinFrom(files) });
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
