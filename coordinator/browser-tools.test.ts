import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  locateBrowserTools,
  provisionBrowserTools,
  provisionRepositoryChromium,
  repositoryPlaywright,
  repositoryPlaywrightVersion,
  type Installer,
} from "./browser-tools.ts";

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-browser-tools-"));
  try {
    await body(join(root, "tools"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Stands in for `pnpm install` and `playwright install`: records each command and leaves what the real one would.
function fakeInstaller({ failDownload = false } = {}) {
  const commands: {
    command: string;
    browsersPath: string | undefined;
    staged: string[];
  }[] = [];
  const run: Installer = async (file, args, { cwd, env }) => {
    commands.push({
      command: [file, ...args].join(" "),
      browsersPath: env.PLAYWRIGHT_BROWSERS_PATH,
      staged: (await readdir(cwd)).sort(),
    });
    if (file === "pnpm") {
      await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
      await writeFile(join(cwd, "node_modules/playwright/index.mjs"), "");
      return;
    }
    if (failDownload) throw new Error("download refused");
    await mkdir(
      join(env.PLAYWRIGHT_BROWSERS_PATH!, "chromium_headless_shell"),
      {
        recursive: true,
      },
    );
  };
  return { commands, run };
}

test("unprovisioned tooling names the pinned version, the directory and the command that provisions it", () =>
  withRoot(async (root) => {
    assert.throws(() => locateBrowserTools(root), {
      message: `Browser tooling (Playwright 1.65.1 and its headless Chromium) is not provisioned at ${join(root, "playwright-1.65.1")}; run \`node coordinator/browser-tools.ts\` on this host`,
    });
  }));

test("provisioning installs the pinned Playwright and its headless Chromium once per version", () =>
  withRoot(async (root) => {
    const installer = fakeInstaller();
    const first = await provisionBrowserTools(root, installer.run);
    const second = await provisionBrowserTools(root, installer.run);

    assert.deepEqual(
      installer.commands.map((entry) => entry.command),
      [
        "pnpm install --frozen-lockfile --ignore-scripts",
        `${process.execPath} node_modules/playwright/cli.js install --only-shell chromium`,
      ],
    );
    assert.deepEqual(second, first);
    assert.deepEqual(first, {
      version: "1.65.1",
      directory: join(root, "playwright-1.65.1"),
      browsersPath: join(root, "playwright-1.65.1", "browsers"),
      playwrightModule: join(
        root,
        "playwright-1.65.1",
        "node_modules/playwright/index.mjs",
      ),
    });
    assert.deepEqual(locateBrowserTools(root), first);
    assert.deepEqual(await readdir(root), ["playwright-1.65.1"]);
  }));

test("the pnpm lockfile, not an npm one, is staged beside the manifest for the install", () =>
  withRoot(async (root) => {
    const installer = fakeInstaller();
    await provisionBrowserTools(root, installer.run);
    assert.deepEqual(installer.commands[0]!.staged, [
      "package.json",
      "pnpm-lock.yaml",
    ]);
  }));

test("a directory provisioned earlier with npm is still accepted", () =>
  withRoot(async (root) => {
    const directory = join(root, "playwright-1.65.1");
    await mkdir(join(directory, "node_modules/playwright"), {
      recursive: true,
    });
    await mkdir(join(directory, "browsers/chromium_headless_shell"), {
      recursive: true,
    });
    await writeFile(join(directory, "package-lock.json"), "{}");
    await writeFile(join(directory, "node_modules/playwright/index.mjs"), "");
    assert.equal(locateBrowserTools(root).directory, directory);
  }));

test("a failed download publishes nothing, so a later run installs from the start", () =>
  withRoot(async (root) => {
    await assert.rejects(
      provisionBrowserTools(root, fakeInstaller({ failDownload: true }).run),
      /download refused/,
    );
    assert.deepEqual(await readdir(root), []);
    assert.throws(() => locateBrowserTools(root), /not provisioned/);

    const retry = fakeInstaller();
    await provisionBrowserTools(root, retry.run);
    assert.equal(retry.commands.length, 2);
  }));

test("the browser download goes into the staged directory, never a shared browser cache", () =>
  withRoot(async (root) => {
    const installer = fakeInstaller();
    await provisionBrowserTools(root, installer.run);
    const download = installer.commands[1]!.browsersPath!;
    assert.ok(download.startsWith(join(root, ".staging-")), download);
  }));

const toolsIn = (root: string) => {
  const directory = join(root, "playwright-1.65.1");
  return {
    version: "1.65.1",
    directory,
    browsersPath: join(directory, "browsers"),
    playwrightModule: join(directory, "node_modules/playwright/index.mjs"),
  };
};

// Real writers' output: the factory's own pnpm 12.26 lockfile, and a package-lock.json that npm 11.21 wrote for the
// same `playwright` pin.
const PNPM_LOCKFILE = readFileSync(
  new URL("browser-tools/pnpm-lock.yaml", import.meta.url),
  "utf8",
);
const NPM_LOCKFILE = readFileSync(
  new URL("fixtures/npm-playwright-1.65.1-package-lock.json", import.meta.url),
  "utf8",
);

test("the repository's resolved Playwright version comes from its pnpm or npm lockfile", () =>
  withRoot(async (root) => {
    await mkdir(root, { recursive: true });
    assert.equal(repositoryPlaywrightVersion(root), undefined);
    await writeFile(join(root, "pnpm-lock.yaml"), PNPM_LOCKFILE);
    assert.equal(repositoryPlaywrightVersion(root), "1.65.1");
    await rm(join(root, "pnpm-lock.yaml"));
    await writeFile(join(root, "package-lock.json"), NPM_LOCKFILE);
    assert.equal(repositoryPlaywrightVersion(root), "1.65.1");
  }));

const pnpmLockfile = (root: string, packages: string[]) =>
  `lockfileVersion: "9.0"\n\nimporters:\n  .:\n${root}\npackages:\n${packages
    .map((name) => `  ${name}:\n    resolution: { integrity: x }\n`)
    .join("\n")}`;

test("a playwright another package pulls in is not the repository's own", () =>
  withRoot(async (root) => {
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "pnpm-lock.yaml"),
      pnpmLockfile(
        "    devDependencies:\n      '@playwright/test':\n        specifier: ^1.66.0\n        version: 1.66.0\n",
        ["'@playwright/test@1.66.0'", "playwright@1.66.0"],
      ),
    );
    assert.equal(repositoryPlaywrightVersion(root), undefined);
    await rm(join(root, "pnpm-lock.yaml"));
    await writeFile(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { "@playwright/test": "^1.66.0" } },
          "node_modules/playwright": { version: "1.66.0" },
        },
      }),
    );
    assert.equal(repositoryPlaywrightVersion(root), undefined);
  }));

test("the root package's own playwright wins over another version in the lockfile", () =>
  withRoot(async (root) => {
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "pnpm-lock.yaml"),
      pnpmLockfile(
        "    devDependencies:\n      playwright:\n        specifier: ^1.66.0\n        version: 1.66.0(foo@1.0.0)\n  packages/web:\n    dependencies:\n      playwright:\n        specifier: ^1.40.0\n        version: 1.40.0\n",
        ["playwright@1.40.0", "playwright@1.66.0(foo@1.0.0)"],
      ),
    );
    assert.equal(repositoryPlaywrightVersion(root), "1.66.0");
    await rm(join(root, "pnpm-lock.yaml"));
    await writeFile(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { playwright: "^1.66.0" } },
          "node_modules/playwright": { version: "1.66.0" },
          "packages/web/node_modules/playwright": { version: "1.40.0" },
        },
      }),
    );
    assert.equal(repositoryPlaywrightVersion(root), "1.66.0");
  }));

test("a lockfile that is not valid JSON names no version instead of failing the review", () =>
  withRoot(async (root) => {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "package-lock.json"), "{bad");
    assert.equal(repositoryPlaywrightVersion(root), undefined);
  }));

test("setup installs the repository's Chromium into the shared browsers path when its version differs from the pin, once", () =>
  withRoot(async (root) => {
    const tools = toolsIn(root);
    await mkdir(tools.browsersPath, { recursive: true });
    const commands: { command: string; browsersPath?: string }[] = [];
    const run: Installer = async (file, args, { cwd, env }) => {
      commands.push({
        command: [file, ...args].join(" "),
        browsersPath: env.PLAYWRIGHT_BROWSERS_PATH,
      });
      if (file === "pnpm")
        await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
    };
    await provisionRepositoryChromium(tools, "1.66.0", run);
    await provisionRepositoryChromium(tools, "1.66.0", run);
    await provisionRepositoryChromium(tools, "1.65.1", run);

    assert.deepEqual(commands, [
      {
        command: "pnpm install --ignore-scripts",
        browsersPath: tools.browsersPath,
      },
      {
        command: `${process.execPath} node_modules/playwright/cli.js install --only-shell chromium`,
        browsersPath: tools.browsersPath,
      },
    ]);
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.startsWith(".staging-")),
      [],
    );
  }));

test("setup hands an abort signal to each install step of the repository's Chromium", () =>
  withRoot(async (root) => {
    const tools = toolsIn(root);
    await mkdir(tools.browsersPath, { recursive: true });
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const run: Installer = async (file, _args, { cwd, signal }) => {
      seen.push(signal);
      if (file === "pnpm")
        await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
    };
    await provisionRepositoryChromium(tools, "1.66.0", run, controller.signal);
    assert.deepEqual(seen, [controller.signal, controller.signal]);
  }));

test("a repository declares playwright when its root or a workspace package lists it as a direct dependency, whatever its lockfile", () =>
  withRoot(async (root) => {
    await mkdir(join(root, "packages", "web"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "x" }));
    assert.equal(repositoryPlaywright(root), undefined);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { "@playwright/test": "^1.66.0" } }),
    );
    assert.equal(repositoryPlaywright(root), undefined);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { playwright: "^1.66.0" } }),
    );
    await writeFile(join(root, "yarn.lock"), "# yarn lockfile v1\n");
    assert.deepEqual(repositoryPlaywright(root), { lockfile: "yarn.lock" });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ workspaces: ["packages/*"] }),
    );
    assert.equal(repositoryPlaywright(root), undefined);
    await writeFile(
      join(root, "packages", "web", "package.json"),
      JSON.stringify({ dependencies: { playwright: "^1.66.0" } }),
    );
    assert.deepEqual(repositoryPlaywright(root), {
      lockfile: "yarn.lock",
      directory: join("packages", "web"),
    });
    await writeFile(join(root, "package-lock.json"), NPM_LOCKFILE);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: { playwright: "1.65.1" },
      }),
    );
    await rm(join(root, "yarn.lock"));
    assert.deepEqual(repositoryPlaywright(root), {
      version: "1.65.1",
      lockfile: "package-lock.json",
    });
  }));

test("a workspace with its own npm v3 lockfile has its version read from it and the matching build provisioned", () =>
  withRoot(async (root) => {
    const web = join(root, "repo", "web");
    await mkdir(web, { recursive: true });
    await writeFile(
      join(web, "package.json"),
      JSON.stringify({ devDependencies: { playwright: "^1.64.1" } }),
    );
    await writeFile(
      join(web, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { playwright: "^1.64.1" } },
          "node_modules/playwright": { version: "1.64.1" },
        },
      }),
    );
    const declared = repositoryPlaywright(join(root, "repo"));
    assert.deepEqual(declared, {
      version: "1.64.1",
      lockfile: join("web", "package-lock.json"),
      directory: "web",
    });
    const tools = toolsIn(root);
    await mkdir(tools.browsersPath, { recursive: true });
    const installed: string[] = [];
    const run: Installer = async (file, args, { cwd }) => {
      if (file === "pnpm") {
        installed.push(await readFile(join(cwd, "package.json"), "utf8"));
        await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
      }
    };
    await provisionRepositoryChromium(tools, declared!.version!, run);
    assert.deepEqual(
      installed.map((text) => JSON.parse(text) as unknown),
      [{ private: true, dependencies: { playwright: "1.64.1" } }],
    );
  }));
