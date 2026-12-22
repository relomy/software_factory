import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

// `browsers.json` of `playwright-core`, copied unchanged from npm (`npm pack playwright-core@<version>`), one per
// version the tests install: 1.65.1 is the pin, 1.64.1 and 1.66.0 stand for repositories' versions.
const browsersJson = (version: string) =>
  readFileSync(
    new URL(
      `fixtures/playwright-core-${version}-browsers.json`,
      import.meta.url,
    ),
    "utf8",
  );
const headlessShellBuild = (manifest: string) =>
  `chromium_headless_shell-${(JSON.parse(manifest) as { browsers: { name: string; revision: string }[] }).browsers.find((browser) => browser.name === "chromium-headless-shell")!.revision}`;

// Stands in for `pnpm install` and `playwright install` with Playwright's link-and-cleanup behaviour, as written in
// playwright-core 1.65.1 `lib/coreBundle.js` (`install`, `_validateInstallationCache`, `_traverseBrowserInstallations`,
// `_deleteStaleBrowsers`): an install writes `.links/<sha1 of the package path>` holding that path, then, unless
// `PLAYWRIGHT_SKIP_BROWSER_GC` is set, deletes every browser directory that no link whose `browsers.json` still
// loads claims, and every link whose does not.
function fakePlaywright(): Installer {
  return async (file, _args, { cwd, env }) => {
    const browsers = env.PLAYWRIGHT_BROWSERS_PATH!;
    const core = join(cwd, "node_modules/playwright-core");
    if (file === "pnpm") {
      const manifest = JSON.parse(
        await readFile(join(cwd, "package.json"), "utf8"),
      ) as { dependencies: { playwright: string } };
      await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
      await writeFile(join(cwd, "node_modules/playwright/index.mjs"), "");
      await mkdir(core, { recursive: true });
      await writeFile(
        join(core, "browsers.json"),
        browsersJson(manifest.dependencies.playwright),
      );
      return;
    }
    const build = headlessShellBuild(
      await readFile(join(core, "browsers.json"), "utf8"),
    );
    const executable = join(
      browsers,
      build,
      "chrome-headless-shell-linux64/chrome-headless-shell",
    );
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "");
    const links = join(browsers, ".links");
    await mkdir(links, { recursive: true });
    await writeFile(
      join(links, createHash("sha1").update(core).digest("hex")),
      core,
    );
    if (env.PLAYWRIGHT_SKIP_BROWSER_GC === "1") return;
    const claimed = new Set<string>();
    const broken: string[] = [];
    for (const link of readdirSync(links)) {
      try {
        claimed.add(
          headlessShellBuild(
            readFileSync(
              join(readFileSync(join(links, link), "utf8"), "browsers.json"),
              "utf8",
            ),
          ),
        );
      } catch {
        broken.push(link);
      }
    }
    await Promise.all([
      ...broken.map((link) => rm(join(links, link))),
      ...readdirSync(browsers)
        .filter((entry) => entry.startsWith("chromium_") && !claimed.has(entry))
        .map((entry) =>
          rm(join(browsers, entry), { recursive: true, force: true }),
        ),
    ]);
  };
}

// Stands in for `pnpm install` and `playwright install`: records each command and leaves what the real one would.
function fakeInstaller({ failDownload = false } = {}) {
  const commands: {
    command: string;
    browsersPath: string | undefined;
    staged: string[];
  }[] = [];
  const fake = fakePlaywright();
  const run: Installer = async (file, args, { cwd, env }) => {
    commands.push({
      command: [file, ...args].join(" "),
      browsersPath: env.PLAYWRIGHT_BROWSERS_PATH,
      staged: (await readdir(cwd)).sort(),
    });
    if (file !== "pnpm" && failDownload) throw new Error("download refused");
    await fake(file, args, { cwd, env });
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
    const tools = await provisionBrowserTools(root, fakePlaywright());
    const commands: { command: string; browsersPath?: string }[] = [];
    const fake = fakePlaywright();
    const run: Installer = async (file, args, options) => {
      commands.push({
        command: [file, ...args].join(" "),
        browsersPath: options.env.PLAYWRIGHT_BROWSERS_PATH,
      });
      await fake(file, args, options);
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

test("every install runs with browser cleanup skipped, so pin and repository versions keep each other's browsers", () =>
  withRoot(async (root) => {
    const run = fakePlaywright();
    const skipped: (string | undefined)[] = [];
    const record: Installer = async (file, args, options) => {
      skipped.push(options.env.PLAYWRIGHT_SKIP_BROWSER_GC);
      await run(file, args, options);
    };
    const tools = await provisionBrowserTools(root, record);
    await provisionRepositoryChromium(tools, "1.64.1", record);
    await provisionRepositoryChromium(tools, "1.66.0", record);
    assert.deepEqual(new Set(skipped), new Set(["1"]));
    assert.deepEqual(
      (await readdir(tools.browsersPath))
        .filter((name) => name.startsWith("chromium_"))
        .sort(),
      [
        "chromium_headless_shell-1248",
        "chromium_headless_shell-1255",
        "chromium_headless_shell-1259",
      ],
    );
  }));

test("an install that leaves no headless-shell executable is an error naming the path, and no marker is written", () =>
  withRoot(async (root) => {
    const tools = await provisionBrowserTools(root, fakePlaywright());
    const run = fakePlaywright();
    const pinRoot = join(root, "pin");
    const noDownload: Installer = (file, args, options) =>
      file === "pnpm" ? run(file, args, options) : Promise.resolve();
    await assert.rejects(
      provisionRepositoryChromium(tools, "1.66.0", noDownload),
      {
        message: new RegExp(
          `executable is missing under .*${join(tools.browsersPath, "chromium_headless_shell-1259").replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
          "u",
        ),
      },
    );
    assert.equal(
      existsSync(join(tools.directory, ".repository-chromium-1.66.0")),
      false,
    );
    await assert.rejects(provisionBrowserTools(pinRoot, noDownload), {
      message: /executable is missing under/u,
    });
    assert.equal(existsSync(toolsIn(pinRoot).directory), false);
  }));

test("a repository install that finds the pin's executable gone is an error naming the pin's path, and no marker is written", () =>
  withRoot(async (root) => {
    const run = fakePlaywright();
    const tools = await provisionBrowserTools(root, run);
    const pinBuild = join(tools.browsersPath, "chromium_headless_shell-1255");
    await rm(pinBuild, { recursive: true });
    await assert.rejects(provisionRepositoryChromium(tools, "1.66.0", run), {
      message: new RegExp(
        `executable is missing under ${pinBuild.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
        "u",
      ),
    });
    assert.equal(
      existsSync(join(tools.directory, ".repository-chromium-1.66.0")),
      false,
    );
  }));

// A repository's Playwright older than the pin: the manifest and layout of playwright-core 1.56.1, whose headless shell
// is `chrome-linux/headless_shell`, and of 1.50.1, whose manifest has no `chromium-headless-shell` entry at all.
function oldPlaywright(browsers: { name: string; revision: string }[]) {
  const old: Installer = async (file, _args, { cwd, env }) => {
    if (file === "pnpm") {
      await mkdir(join(cwd, "node_modules/playwright"), { recursive: true });
      await mkdir(join(cwd, "node_modules/playwright-core"), {
        recursive: true,
      });
      await writeFile(
        join(cwd, "node_modules/playwright-core/browsers.json"),
        JSON.stringify({ browsers }),
      );
      return;
    }
    const executable = join(
      env.PLAYWRIGHT_BROWSERS_PATH!,
      "chromium_headless_shell-1194/chrome-linux/headless_shell",
    );
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "");
  };
  return old;
}

test("a repository's older Playwright, whose headless shell is named headless_shell, installs and gets a marker", () =>
  withRoot(async (root) => {
    const tools = await provisionBrowserTools(root, fakePlaywright());
    await provisionRepositoryChromium(
      tools,
      "1.56.1",
      oldPlaywright([{ name: "chromium-headless-shell", revision: "1194" }]),
    );
    assert.equal(
      readFileSync(
        join(tools.directory, ".repository-chromium-1.56.1"),
        "utf8",
      ),
      join(
        tools.browsersPath,
        "chromium_headless_shell-1194/chrome-linux/headless_shell",
      ),
    );
  }));

test("a repository's Playwright without a headless-shell build in its manifest is an error that says so", () =>
  withRoot(async (root) => {
    const tools = await provisionBrowserTools(root, fakePlaywright());
    await assert.rejects(
      provisionRepositoryChromium(
        tools,
        "1.50.1",
        oldPlaywright([{ name: "chromium", revision: "1155" }]),
      ),
      { message: /lists no chromium-headless-shell build/u },
    );
  }));

test("a repository install does not download anything while the pin's executable is gone", () =>
  withRoot(async (root) => {
    const run = fakePlaywright();
    const tools = await provisionBrowserTools(root, run);
    await rm(join(tools.browsersPath, "chromium_headless_shell-1255"), {
      recursive: true,
    });
    let installs = 0;
    await assert.rejects(
      provisionRepositoryChromium(tools, "1.66.0", async (...args) => {
        installs += 1;
        await run(...args);
      }),
      { message: /executable is missing under/u },
    );
    assert.equal(installs, 0);
  }));

test("a marker whose executable is gone does not skip the install", () =>
  withRoot(async (root) => {
    const run = fakePlaywright();
    const tools = await provisionBrowserTools(root, run);
    await provisionRepositoryChromium(tools, "1.66.0", run);
    await rm(join(tools.browsersPath, "chromium_headless_shell-1259"), {
      recursive: true,
    });
    let installs = 0;
    await provisionRepositoryChromium(tools, "1.66.0", async (...args) => {
      installs += 1;
      await run(...args);
    });
    assert.equal(installs, 2);
    assert.equal(
      existsSync(join(tools.browsersPath, "chromium_headless_shell-1259")),
      true,
    );
  }));

test("setup hands an abort signal to each install step of the repository's Chromium", () =>
  withRoot(async (root) => {
    const tools = await provisionBrowserTools(root, fakePlaywright());
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const fake = fakePlaywright();
    const run: Installer = async (file, args, options) => {
      seen.push(options.signal);
      await fake(file, args, options);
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
    const tools = await provisionBrowserTools(root, fakePlaywright());
    const installed: string[] = [];
    const fake = fakePlaywright();
    const run: Installer = async (file, args, options) => {
      if (file === "pnpm")
        installed.push(
          await readFile(join(options.cwd, "package.json"), "utf8"),
        );
      await fake(file, args, options);
    };
    await provisionRepositoryChromium(tools, declared!.version!, run);
    assert.deepEqual(
      installed.map((text) => JSON.parse(text) as unknown),
      [{ private: true, dependencies: { playwright: "1.64.1" } }],
    );
  }));
