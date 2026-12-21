// The host-owned Playwright and headless Chromium that browser validation mounts read-only into a review sandbox:
// one directory per pinned version, outside every state directory and so outside every sandbox write grant. The pin
// is `coordinator/browser-tools/package.json` and its lockfile; Playwright's own version fixes the Chromium build.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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
  return tools;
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
export function repositoryPlaywrightVersion(repositoryPath: string) {
  const pnpm = join(repositoryPath, "pnpm-lock.yaml");
  if (existsSync(pnpm)) return pnpmRootPlaywright(readFileSync(pnpm, "utf8"));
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
  const root = lock.packages?.[""];
  const direct = [
    root?.dependencies,
    root?.devDependencies,
    root?.optionalDependencies,
  ].some((group) => group?.playwright !== undefined);
  return direct
    ? lock.packages?.["node_modules/playwright"]?.version
    : undefined;
}

function pnpmRootPlaywright(lockfile: string) {
  const lines = lockfile.split("\n");
  const start = lines.findIndex((line) => /^ {2}'?\.'?:\s*$/u.test(line));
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

/**
 * Installs a repository's Chromium build beside the pin's into the shared browsers path, once per version.
 * Playwright keeps builds side by side, so a launch by either version finds its own. An abort of `signal` stops the
 * install that is running.
 */
export async function provisionRepositoryChromium(
  tools: BrowserTools,
  version: string,
  run: Installer = install,
  signal?: AbortSignal,
) {
  if (version === tools.version) return;
  const marker = join(tools.directory, `.repository-chromium-${version}`);
  if (existsSync(marker)) return;
  const staging = await mkdtemp(join(dirname(tools.directory), ".staging-"));
  try {
    await writeFile(
      join(staging, "package.json"),
      JSON.stringify({ private: true, dependencies: { playwright: version } }),
    );
    const env = {
      ...process.env,
      PLAYWRIGHT_BROWSERS_PATH: tools.browsersPath,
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
    await writeFile(marker, "");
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
