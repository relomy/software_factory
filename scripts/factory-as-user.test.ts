// scripts/factory-as-user.sh: the operator's wrapper runs a coordinator command as the factory user through a
// recording `sudo` stub on PATH. Tests assert the sudo argument list, never a real sudo or a real credential.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const wrapper = resolve("scripts/factory-as-user.sh");
const factoryHome = "/fixture-factory-home";
const factoryRoot = `${factoryHome}/.local/share/software-factory/checkouts`;

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-as-user-"));
  const bin = join(root, "bin");
  const record = join(root, "sudo-args");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "sudo"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${record}"\n`,
    { mode: 0o755 }
  );
  try {
    const result = spawnSync("bash", [wrapper, ...args], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FACTORY_USER_HOME: factoryHome,
        FACTORY_APP_KEY_FILE: "/fixture/app key.pem",
        FACTORY_APP_CLIENT_ID: "Iv23fixtureclient",
        FACTORY_APP_SLUG: "fixture-app",
        ...env,
      },
      encoding: "utf8",
    });
    const sudoArgs = existsSync(record)
      ? readFileSync(record, "utf8").trimEnd().split("\n")
      : undefined;
    return { ...result, sudoArgs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const appArgs = [
  "--unattended",
  "--writer-app-key-file",
  "/fixture/app key.pem",
  "--writer-app-client-id",
  "Iv23fixtureclient",
  "--writer-app-slug",
  "fixture-app",
];

test("a coordinator command runs as the factory user in its checkout with the App writer arguments", () => {
  const { status, sudoArgs, stderr } = run([
    "explore",
    "relomy/dk_results",
    "--issue",
    "12",
    "--model",
    "m",
  ]);
  assert.equal(status, 0, stderr);
  assert.ok(sudoArgs);
  const asUser = sudoArgs.indexOf("-u");
  assert.equal(sudoArgs[asUser + 1], "factory");
  const tail = sudoArgs.slice(sudoArgs.indexOf("node"));
  assert.deepEqual(tail, [
    "node",
    "coordinator/cli.ts",
    "explore",
    "--issue",
    "12",
    "--model",
    "m",
    "--repo",
    `${factoryRoot}/relomy/dk_results`,
    ...appArgs,
  ]);
  assert.ok(sudoArgs.includes(`${factoryRoot}/relomy/software_factory`));
});

test("a subcommand and the command's own flags pass through before the injected arguments", () => {
  const { sudoArgs } = run([
    "explore",
    "relomy/dk_results",
    "publish",
    "--run-id",
    "r1",
  ]);
  assert.ok(sudoArgs);
  const at = sudoArgs.indexOf("explore");
  assert.deepEqual(sudoArgs.slice(at, at + 3), [
    "explore",
    "publish",
    "--run-id",
  ]);
});

test("onboarding runs as the factory user without writer arguments", () => {
  const { status, sudoArgs } = run(["onboard", "relomy/dk_results", "--check"]);
  assert.equal(status, 0);
  assert.ok(sudoArgs);
  assert.equal(sudoArgs[sudoArgs.indexOf("-u") + 1], "factory");
  assert.deepEqual(sudoArgs.slice(sudoArgs.indexOf("node")), [
    "node",
    "scripts/onboard-cli.ts",
    "relomy/dk_results",
    "--check",
  ]);
});

for (const bad of [
  "/Users/operator/worktree",
  "./relomy/dk_results",
  "../dk_results",
  "~/repo",
  "relomy",
  "relomy/dk_results/extra",
  "relomy/..",
  "re lomy/x",
  "",
]) {
  test(`${JSON.stringify(bad)} is refused with no sudo call`, () => {
    const { status, sudoArgs, stderr } = run(["explore", bad, "--issue", "1"]);
    assert.notEqual(status, 0);
    assert.equal(sudoArgs, undefined);
    assert.match(stderr, /owner\/repo/);
  });
}

test("an unknown command, a --repo override and missing App settings are refused with no sudo call", () => {
  for (const [args, env] of [
    [["shell", "relomy/dk_results"], {}],
    [["explore", "relomy/dk_results", "--repo", "/Users/operator/x"], {}],
    [["explore", "relomy/dk_results", "--unattended"], {}],
    [["explore", "relomy/dk_results"], { FACTORY_APP_SLUG: "" }],
  ] as [string[], NodeJS.ProcessEnv][]) {
    const { status, sudoArgs } = run(args, env);
    assert.notEqual(status, 0, args.join(" "));
    assert.equal(sudoArgs, undefined, args.join(" "));
  }
});
