// The host-owned Playwright and headless Chromium that browser validation mounts read-only into a review sandbox:
// one directory per pinned version, outside every state directory and so outside every sandbox write grant. The pin
// is `coordinator/browser-tools/package.json` and its lockfile; Playwright's own version fixes the Chromium build.
import { execFile } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessageText } from "./error-output.ts";

const MANIFEST_DIRECTORY = fileURLToPath(
  new URL("browser-tools", import.meta.url),
);
// One bound for each of the two network steps.
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

export interface BrowserTools {
  version: string;
  directory: string;
  browsersPath: string;
  playwrightModule: string;
}

export type Installer = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<void>;

export function defaultBrowserToolsRoot(home = homedir()) {
  return join(home, ".local", "share", "software-factory", "browser-tools");
}

function pinnedVersion() {
  const manifest = JSON.parse(
    readFileSync(join(MANIFEST_DIRECTORY, "package.json"), "utf8"),
  ) as { dependencies: { playwright: string } };
  return manifest.dependencies.playwright;
}

function toolsIn(root: string): BrowserTools {
  const version = pinnedVersion();
  const directory = join(root, `playwright-${version}`);
  return {
    version,
    directory,
    browsersPath: join(directory, "browsers"),
    playwrightModule: join(directory, "node_modules/playwright/index.mjs"),
  };
}

/** The provisioned tooling of the pinned version, or an error that says how to provision it. */
export function locateBrowserTools(root = defaultBrowserToolsRoot()) {
  const tools = toolsIn(root);
  if (!existsSync(tools.playwrightModule) || !existsSync(tools.browsersPath))
    throw new Error(
      `Browser tooling (Playwright ${tools.version} and its headless Chromium) is not provisioned at ${tools.directory}; run \`node coordinator/browser-tools.ts\` on this host`,
    );
  assertPinExecutable(tools);
  return tools;
}

/** Throws, naming the missing build's path and the repair steps, when the pin's headless-shell executable is gone. */
function assertPinExecutable(tools: BrowserTools) {
  try {
    headlessShellExecutable(tools.directory, tools.browsersPath);
  } catch (error) {
    // Whatever is wrong with the pin's files, the way out is the same.
    throw new Error(
      `${errorMessageText(error)}; repair it: stop any browser review that is running, delete ${tools.directory}, then run \`node coordinator/browser-tools.ts\` on this host`,
      { cause: error },
    );
  }
}

/**
 * The headless-shell executable Playwright's own `install` leaves for the version installed in `packageDirectory`,
 * found through its build's directory name in `browsers.json`. Throws, naming the build's path, when it is missing.
 *
 * Read from playwright-core 1.65.1 (the pin; later versions are not known to differ), whose source is the writer:
 * - `browsers.json`, shipped in the package: `browsers[]` entries with `name` and `revision`, here
 *   `chromium-headless-shell`.
 * - `lib/coreBundle.js`, registry: a build installs into `<browsers path>/<name with "-" as "_">-<revision>`, and its
 *   executable is `chrome-headless-shell-<platform>/chrome-headless-shell` (`.exe` on Windows), found here by name
 *   because the platform directory varies. Playwright 1.49 to 1.56 (and linux-arm64 up to 1.63) name it
 *   `chrome-linux/headless_shell` instead, read from those releases' registry, so that name is accepted too. 1.50.x has
 *   no `chromium-headless-shell` entry in `browsers.json`, which is an error of its own. Versions newer than 1.66 are
 *   not known to differ.
 * Under pnpm `playwright-core` sits beside the realpath of `playwright`; under npm it is hoisted into `node_modules`,
 * hence the two places `browsers.json` is looked for. `coordinator/fixtures/playwright-core-*-browsers.json` are the
 * real manifests.
 */
function headlessShellExecutable(
  packageDirectory: string,
  browsersPath: string,
) {
  const playwright = realpathSync(
    join(packageDirectory, "node_modules/playwright"),
  );
  const manifest = [
    join(dirname(playwright), "playwright-core/browsers.json"),
    join(packageDirectory, "node_modules/playwright-core/browsers.json"),
  ].find((path) => existsSync(path));
  if (manifest === undefined)
    throw new Error(
      `Browser environment error: browsers.json is missing beside ${playwright}`,
    );
  const { browsers } = JSON.parse(readFileSync(manifest, "utf8")) as {
    browsers: { name: string; revision: string }[];
  };
  const revision = browsers.find(
    (browser) => browser.name === "chromium-headless-shell",
  )?.revision;
  if (revision === undefined)
    throw new Error(
      `Browser environment error: ${manifest} lists no chromium-headless-shell build`,
    );
  const build = join(browsersPath, `chromium_headless_shell-${revision}`);
  // Follows a link, so one whose target is gone is no executable.
  const isFile = (path: string) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const findHeadlessShell = (directory: string): string | undefined => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // No such directory: no executable there.
      return undefined;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const found = findHeadlessShell(path);
        if (found) return found;
      } else if (
        /^(chrome-headless-shell|headless_shell)(\.exe)?$/u.test(entry.name) &&
        isFile(path)
      ) {
        return path;
      }
    }
    return undefined;
  };
  const executable = findHeadlessShell(build);
  if (executable === undefined)
    throw new Error(
      `Browser environment error: the headless-shell executable is missing under ${build}`,
    );
  return executable;
}

const install: Installer = async (file, args, options) => {
  await promisify(execFile)(file, args, {
    ...options,
    timeout: INSTALL_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
};

/** Installs the pinned version once. The directory appears only when both downloads succeeded. */
export async function provisionBrowserTools(
  root = defaultBrowserToolsRoot(),
  run: Installer = install,
) {
  const tools = toolsIn(root);
  if (existsSync(tools.directory)) return locateBrowserTools(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(root, ".staging-"));
  try {
    // coordinator/ cannot import scripts/, so scripts/project-install.ts and
    // hook-fixture-source.ts name the same lockfile and install command.
    await Promise.all(
      ["package.json", "pnpm-lock.yaml"].map((name) =>
        copyFile(join(MANIFEST_DIRECTORY, name), join(staging, name)),
      ),
    );
    const env = {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: join(staging, "browsers"),
      PLAYWRIGHT_SKIP_BROWSER_GC: "1",
    };
    await run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: staging,
      env,
    });
    await run(
      process.execPath,
      ["node_modules/playwright/cli.js", "install", "--only-shell", "chromium"],
      { cwd: staging, env },
    );
    headlessShellExecutable(staging, join(staging, "browsers"));
    await rename(staging, tools.directory);
  } catch (error) {
    // A concurrent provisioning may have published the same version first.
    if (!existsSync(tools.directory)) throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return locateBrowserTools(root);
}

/**
 * The `playwright` version the repository's own root package depends on, from `pnpm-lock.yaml` or `package-lock.json`.
 * Only a direct dependency counts: a `playwright` another package pulls in is not one the repository's scripts can
 * `require` (pnpm does not hoist it), and a different version nested in a workspace package is not the root's.
 * Nothing when there is none, or when a `package-lock.json` is not valid JSON.
 *
 * Formats read, both pinned by a real writer's output in `coordinator/fixtures` and `coordinator/browser-tools`:
 * - pnpm lockfile v9 (`lockfileVersion: "9.0"`, pnpm 12.26): the root importer `importers: .:` lists `playwright`
 *   under `dependencies`, `devDependencies` or `optionalDependencies` with its resolved `version`, which may carry
 *   a peer suffix in parentheses. Older layouts are not read. See https://pnpm.io/git#lockfile-format.
 * - npm lockfile v3 (`lockfileVersion: 3`, npm 11.21): `packages[""]` names `playwright` as a dependency, and
 *   `packages["node_modules/playwright"].version` is the root installation. See
 *   https://docs.npmjs.com/cli/configuring-npm/package-lock-json.
 */
export function repositoryPlaywrightVersion(
  repositoryPath: string,
  workspace = ".",
) {
  const pnpm = join(repositoryPath, "pnpm-lock.yaml");
  if (existsSync(pnpm))
    return pnpmImporterPlaywright(readFileSync(pnpm, "utf8"), workspace);
  const npm = join(repositoryPath, "package-lock.json");
  if (!existsSync(npm)) return undefined;
  let lock: {
    packages?: Record<
      string,
      | {
          version?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        }
      | undefined
    >;
  };
  try {
    lock = JSON.parse(readFileSync(npm, "utf8")) as typeof lock;
  } catch {
    return undefined;
  }
  const prefix = workspace === "." ? "" : `${workspace}/`;
  const root = lock.packages?.[workspace === "." ? "" : workspace];
  const direct = [
    root?.dependencies,
    root?.devDependencies,
    root?.optionalDependencies,
  ].some((group) => group?.playwright !== undefined);
  if (!direct) return undefined;
  return (
    lock.packages?.[`${prefix}node_modules/playwright`] ??
    lock.packages?.["node_modules/playwright"]
  )?.version;
}

function pnpmImporterPlaywright(lockfile: string, workspace: string) {
  const key = workspace.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const lines = lockfile.split("\n");
  const start = lines.findIndex((line) =>
    new RegExp(`^ {2}['"]?${key}['"]?:\\s*$`, "u").test(line),
  );
  if (start < 0 || !lines.slice(0, start).includes("importers:"))
    return undefined;
  const end = lines.findIndex(
    (line, index) => index > start && /^ {0,2}\S/u.test(line),
  );
  const root = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
  return /^ {6}'?playwright'?:\n(?: {8}\S.*\n)*? {8}version: ['"]?(\d[^\s('"]*)/mu.exec(
    `${root}\n`,
  )?.[1];
}

const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function declaresPlaywright(directory: string) {
  const manifest = readJson(join(directory, "package.json"));
  return ["dependencies", "devDependencies"].some((group) => {
    const dependencies = manifest?.[group];
    return (
      typeof dependencies === "object" &&
      dependencies !== null &&
      "playwright" in dependencies
    );
  });
}

// Workspace directories from `workspaces` (npm, yarn, bun) or `pnpm-workspace.yaml`: literal paths and `dir/*`.
function workspaceDirectories(repositoryPath: string) {
  const workspaces = readJson(join(repositoryPath, "package.json"))?.workspaces;
  const patterns: string[] = [];
  const listed = Array.isArray(workspaces)
    ? workspaces
    : (workspaces as { packages?: unknown } | undefined)?.packages;
  if (Array.isArray(listed))
    patterns.push(...listed.filter((x) => typeof x === "string"));
  const pnpm = join(repositoryPath, "pnpm-workspace.yaml");
  if (existsSync(pnpm))
    for (const match of readFileSync(pnpm, "utf8").matchAll(
      /^\s+-\s+['"]?([^'"#\s]+)['"]?\s*$/gmu,
    ))
      patterns.push(match[1]!);
  const directories: string[] = [];
  for (const pattern of patterns) {
    const clean = pattern.replace(/^\.\//u, "").replace(/\/$/u, "");
    if (clean.startsWith("!") || clean.includes("..")) continue;
    if (clean.endsWith("/*") && !clean.slice(0, -2).includes("*")) {
      const parent = join(repositoryPath, clean.slice(0, -2));
      try {
        for (const entry of readdirSync(parent, { withFileTypes: true }))
          if (entry.isDirectory()) directories.push(join(parent, entry.name));
      } catch {
        // No such directory: nothing declared there.
      }
    } else if (!clean.includes("*"))
      directories.push(join(repositoryPath, clean));
  }
  return directories;
}

export interface RepositoryPlaywright {
  /** Absent when the lockfile is of a format the reader does not handle, or lists no installation. */
  version?: string;
  /** The lockfile the version is read from, or the repository's only one; none when it has no lockfile. */
  lockfile?: string;
  /** The package that declares playwright, relative to the repository; absent for the root. */
  directory?: string;
}

// Directories other than the root that may hold a package: workspaces, then every directory one level down (a
// repository whose web app sits in `web/` has no root workspace declaration).
function packageDirectories(repositoryPath: string) {
  const children: string[] = [];
  try {
    for (const entry of readdirSync(repositoryPath, { withFileTypes: true }))
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        entry.name !== "node_modules"
      )
        children.push(join(repositoryPath, entry.name));
  } catch {
    // Unreadable: no package below the root.
  }
  return [...new Set([...workspaceDirectories(repositoryPath), ...children])];
}

/**
 * What the repository declares of Playwright, from `package.json` files, not from what a lockfile parses to. Nothing
 * unless `playwright` is a direct dependency (`dependencies` or `devDependencies`) of the root package or, failing
 * that, of a workspace package or a package one directory down: a repository that does not declare it has no
 * Playwright of its own to match, and its reviewer uses the factory's. The version comes from the lockfile of the
 * declaring package, then from the root's, when the reader finds one.
 */
export function repositoryPlaywright(
  repositoryPath: string,
): RepositoryPlaywright | undefined {
  const declaring = declaresPlaywright(repositoryPath)
    ? repositoryPath
    : packageDirectories(repositoryPath).find(declaresPlaywright);
  if (declaring === undefined) return undefined;
  const directory =
    declaring === repositoryPath
      ? undefined
      : relative(repositoryPath, declaring);
  const own = (path: string) =>
    LOCKFILES.find((name) => existsSync(join(path, name)));
  const version =
    (directory ? repositoryPlaywrightVersion(declaring) : undefined) ??
    repositoryPlaywrightVersion(repositoryPath, directory);
  const lockfileDirectory =
    directory && own(declaring) ? declaring : repositoryPath;
  const lockfile = own(lockfileDirectory);
  return {
    ...(version ? { version } : {}),
    ...(lockfile
      ? {
          lockfile: relative(repositoryPath, join(lockfileDirectory, lockfile)),
        }
      : {}),
    ...(directory ? { directory } : {}),
  };
}

/**
 * Installs a repository's Chromium build beside the pin's into the shared browsers path, once per version.
 * Playwright keeps builds side by side, so a launch by either version finds its own. An abort of `signal` stops the
 * install that is running. Every install runs with `PLAYWRIGHT_SKIP_BROWSER_GC=1`: otherwise Playwright deletes every
 * build no valid link claims, which is each other version's here.
 */
export async function provisionRepositoryChromium(
  tools: BrowserTools,
  version: string,
  run: Installer = install,
  signal?: AbortSignal,
) {
  assertPinExecutable(tools);
  if (version === tools.version) return;
  const marker = join(tools.directory, `.repository-chromium-${version}`);
  // The marker records the executable it vouches for, so it counts only while that file exists.
  if (existsSync(marker) && existsSync(readFileSync(marker, "utf8"))) return;
  const staging = await mkdtemp(join(dirname(tools.directory), ".staging-"));
  try {
    await writeFile(
      join(staging, "package.json"),
      JSON.stringify({ private: true, dependencies: { playwright: version } }),
    );
    const env = {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: tools.browsersPath,
      PLAYWRIGHT_SKIP_BROWSER_GC: "1",
    };
    await run("pnpm", ["install", "--ignore-scripts"], {
      cwd: staging,
      env,
      signal,
    });
    await run(
      process.execPath,
      ["node_modules/playwright/cli.js", "install", "--only-shell", "chromium"],
      { cwd: staging, env, signal },
    );
    const executable = headlessShellExecutable(staging, tools.browsersPath);
    // The pin's build must have survived this install too: a broken one fails every review, whichever version it uses.
    assertPinExecutable(tools);
    await writeFile(marker, executable);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const tools = await provisionBrowserTools();
  console.log(`Playwright ${tools.version} provisioned at ${tools.directory}`);
}
