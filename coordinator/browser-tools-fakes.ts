import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Installer } from "./browser-tools.ts";

export async function withRoot(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-browser-tools-"));
  try {
    await body(join(root, "tools"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// `browsers.json` of `playwright-core`, copied unchanged from npm (`npm pack playwright-core@<version>`), one per
// version the tests install: 1.65.1 is the pin, 1.64.1 and 1.66.0 stand for repositories' versions.
export const browsersJson = (version: string) =>
  readFileSync(
    new URL(
      `fixtures/playwright-core-${version}-browsers.json`,
      import.meta.url,
    ),
    "utf8",
  );
export const headlessShellBuild = (manifest: string) =>
  `chromium_headless_shell-${(JSON.parse(manifest) as { browsers: { name: string; revision: string }[] }).browsers.find((browser) => browser.name === "chromium-headless-shell")!.revision}`;

// A valid fake of the pin's provisioned directory, as `locateBrowserTools` requires it: the `playwright` module, the
// `playwright-core` manifest and the headless-shell executable of the build it names, with the manifest of the pin
// the directory is named for (`playwright-<version>`).
export async function provisionFakePin(directory: string) {
  const version = directory.slice(directory.lastIndexOf("playwright-") + 11);
  const manifest = browsersJson(version);
  await mkdir(join(directory, "node_modules/playwright"), { recursive: true });
  await writeFile(join(directory, "node_modules/playwright/index.mjs"), "");
  await mkdir(join(directory, "node_modules/playwright-core"), {
    recursive: true,
  });
  await writeFile(
    join(directory, "node_modules/playwright-core/browsers.json"),
    manifest,
  );
  const executable = join(
    directory,
    "browsers",
    headlessShellBuild(manifest),
    "chrome-headless-shell-linux64/chrome-headless-shell",
  );
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "");
}

// Stands in for `pnpm install` and `playwright install` with Playwright's link-and-cleanup behaviour, as written in
// playwright-core 1.65.1 `lib/coreBundle.js` (`install`, `_validateInstallationCache`, `_traverseBrowserInstallations`,
// `_deleteStaleBrowsers`): an install writes `.links/<sha1 of the package path>` holding that path, then, unless
// `PLAYWRIGHT_SKIP_BROWSER_GC` is set, deletes every browser directory that no link whose `browsers.json` still
// loads claims, and every link whose does not.
export function fakePlaywright(): Installer {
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
