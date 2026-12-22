import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "../scripts/test-support/child-env.ts";
import {
  defaultBrowserToolsRoot,
  locateBrowserTools,
  provisionBrowserTools,
  provisionRepositoryChromium,
  type Installer,
} from "./browser-tools.ts";
import {
  browsersJson,
  fakePlaywright,
  headlessShellBuild,
  withRoot,
} from "./browser-tools-fakes.ts";

const escapePattern = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// The pin's directory is present, its headless-shell build deleted: the #1327 outage.
async function withBrokenPin(
  body: (
    tools: Awaited<ReturnType<typeof provisionBrowserTools>>,
    run: Installer,
    missing: RegExp,
  ) => Promise<void>,
) {
  await withRoot(async (root) => {
    const run = fakePlaywright();
    const tools = await provisionBrowserTools(root, run);
    const build = join(
      tools.browsersPath,
      headlessShellBuild(browsersJson(tools.version)),
    );
    await rm(build, { recursive: true });
    await body(
      tools,
      run,
      new RegExp(
        `executable is missing under ${escapePattern(build)}.*delete ${escapePattern(tools.directory)}.*node coordinator/browser-tools\\.ts`,
        "u",
      ),
    );
  });
}

test("a pin whose executable is missing is not located, and the error names the build and the repair steps", () =>
  withBrokenPin(async (tools, _run, missing) => {
    assert.throws(() => locateBrowserTools(dirname(tools.directory)), {
      message: missing,
    });
  }));

test("provisioning never reports success for a pin whose executable is missing", () =>
  withBrokenPin(async (tools, run, missing) => {
    await assert.rejects(provisionBrowserTools(dirname(tools.directory), run), {
      message: missing,
    });
  }));

test("a repository using the pin's own version stops when the pin's executable is missing", () =>
  withBrokenPin(async (tools, run, missing) => {
    await assert.rejects(provisionRepositoryChromium(tools, "1.65.1", run), {
      message: missing,
    });
  }));

test("a repository whose marker is valid stops when the pin's executable is missing", () =>
  withBrokenPin(async (tools, run, missing) => {
    await writeFile(
      join(tools.directory, ".repository-chromium-1.66.0"),
      join(tools.browsersPath, "marker-executable"),
    );
    await writeFile(join(tools.browsersPath, "marker-executable"), "");
    await assert.rejects(provisionRepositoryChromium(tools, "1.66.0", run), {
      message: missing,
    });
  }));

const repairSteps = (directory: string) =>
  new RegExp(
    `delete ${escapePattern(directory)}.*node coordinator/browser-tools\\.ts`,
    "u",
  );

test("a pin whose browsers.json is gone fails with the repair steps too", () =>
  withBrokenPin(async (tools) => {
    await rm(join(tools.directory, "node_modules/playwright-core"), {
      recursive: true,
    });
    const message = new RegExp(
      `browsers\\.json is missing.*${repairSteps(tools.directory).source}`,
      "u",
    );
    assert.throws(() => locateBrowserTools(dirname(tools.directory)), {
      message,
    });
    await assert.rejects(
      provisionRepositoryChromium(tools, "1.66.0", fakePlaywright()),
      { message },
    );
  }));

test("a pin whose playwright link dangles fails with the repair steps, not a raw ENOENT", () =>
  withBrokenPin(async (tools) => {
    await rm(join(tools.directory, "node_modules/playwright"), {
      recursive: true,
    });
    await symlink(
      join(tools.directory, "nowhere"),
      join(tools.directory, "node_modules/playwright"),
    );
    await assert.rejects(
      provisionRepositoryChromium(tools, "1.66.0", fakePlaywright()),
      { message: repairSteps(tools.directory) },
    );
  }));

test("a dangling link named like the headless shell does not count as the executable", () =>
  withBrokenPin(async (tools, _run, missing) => {
    const build = join(
      tools.browsersPath,
      headlessShellBuild(browsersJson(tools.version)),
    );
    await mkdir(join(build, "chrome-headless-shell-linux64"), {
      recursive: true,
    });
    await symlink(
      join(build, "nowhere"),
      join(build, "chrome-headless-shell-linux64/chrome-headless-shell"),
    );
    assert.throws(() => locateBrowserTools(dirname(tools.directory)), {
      message: missing,
    });
  }));

test("a pin whose build directory is empty is not located", () =>
  withBrokenPin(async (tools, _run, missing) => {
    await mkdir(
      join(tools.browsersPath, headlessShellBuild(browsersJson(tools.version))),
    );
    assert.throws(() => locateBrowserTools(dirname(tools.directory)), {
      message: missing,
    });
  }));

test("running browser-tools.ts on a pin whose executable is missing exits non-zero with the repair steps", () =>
  withBrokenPin(async (tools) => {
    const home = join(dirname(dirname(tools.directory)), "home");
    const root = defaultBrowserToolsRoot(home);
    await mkdir(dirname(root), { recursive: true });
    await rename(dirname(tools.directory), root);
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("browser-tools.ts", import.meta.url))],
      { env: { ...childEnv(), HOME: home }, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /provisioned at/u);
    assert.match(result.stderr, /executable is missing under/u);
    assert.match(
      result.stderr,
      repairSteps(join(root, `playwright-${tools.version}`)),
    );
  }));
