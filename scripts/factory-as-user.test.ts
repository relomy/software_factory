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

// Every `sudo` call is recorded, one argument per line after a marker. The stub stands in for the refresh too:
// FAKE_REFRESH_STATUS and FAKE_REFRESH_MESSAGE make it refuse as the real refresh does, FAKE_SCRIPT=absent makes the refresh script missing, and
// FAKE_SCRIPT_STATUS fails the sudo call that looks for it.
function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-as-user-"));
  const bin = join(root, "bin");
  const record = join(root, "sudo-args");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "sudo"),
    `#!/bin/sh
{ echo '--call--'; for a in "$@"; do printf '%s\\n' "$a"; done; } >> "${record}"
case " $* " in
  *"echo present"*)
    [ "\${FAKE_SCRIPT_STATUS:-0}" = 0 ] || { echo "sudo: a password is required" >&2; exit "$FAKE_SCRIPT_STATUS"; }
    echo "\${FAKE_SCRIPT:-present}"; exit 0 ;;
  *" scripts/factory-checkout-refresh.ts "*)
    [ -z "$FAKE_REFRESH_MESSAGE" ] || echo "$FAKE_REFRESH_MESSAGE" >&2
    exit "\${FAKE_REFRESH_STATUS:-0}" ;;
esac
`,
    { mode: 0o755 },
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
    const calls = existsSync(record)
      ? readFileSync(record, "utf8")
          .split("--call--\n")
          .slice(1)
          .map((call) => call.trimEnd().split("\n"))
      : [];
    // The last call is the command the wrapper ran; undefined when it ran none.
    return { ...result, calls, sudoArgs: calls.at(-1) };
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

const refreshArgs = [
  "node",
  "scripts/factory-checkout-refresh.ts",
  `${factoryRoot}/relomy/software_factory`,
  "--writer-app-key-file",
  "/fixture/app key.pem",
  "--writer-app-client-id",
  "Iv23fixtureclient",
  "--writer-app-slug",
  "fixture-app",
];

for (const [command, entry] of [
  ["explore", "coordinator/cli.ts"],
  ["onboard", "scripts/onboard-cli.ts"],
] as const)
  test(`${command} fast-forwards the factory user's software_factory checkout with the App writer settings first`, () => {
    const { status, calls, stderr } = run([command, "relomy/dk_results"]);
    assert.equal(status, 0, stderr);
    assert.equal(calls.length, 3);
    const [, refresh, coordinator] = calls as [string[], string[], string[]];
    for (const call of calls) {
      assert.equal(call[call.indexOf("-u") + 1], "factory");
      assert.ok(call.includes(`${factoryRoot}/relomy/software_factory`));
    }
    assert.deepEqual(refresh.slice(refresh.indexOf("node")), refreshArgs);
    assert.equal(coordinator[coordinator.indexOf("node") + 1], entry);
  });

for (const command of ["explore", "onboard"])
  test(`a refused refresh stops ${command} before any command runs, and says why`, () => {
    const { status, calls, stderr } = run([command, "relomy/dk_results"], {
      FAKE_REFRESH_STATUS: "1",
      FAKE_REFRESH_MESSAGE:
        "Forwarded source must be a clean main checkout with its canonical HTTPS origin",
    });
    assert.equal(status, 1);
    // Only the script check and the refresh ran: no coordinator and no onboarding.
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]?.slice(calls[1].indexOf("node")), refreshArgs);
    assert.match(stderr, /clean main checkout/u);
    assert.match(stderr, /software_factory checkout was not refreshed/u);
    assert.match(stderr, /nothing ran/u);
  });

for (const command of ["explore", "onboard"]) {
  test(`a checkout without the refresh script stops ${command} with the one-time update, before any refresh or command`, () => {
    const { status, calls, stderr } = run([command, "relomy/dk_results"], {
      FAKE_SCRIPT: "absent",
    });
    assert.equal(status, 1);
    // Only the probe ran.
    assert.equal(calls.length, 1);
    assert.match(stderr, /has no scripts\/factory-checkout-refresh\.ts/u);
    assert.match(stderr, /update it once by hand/u);
    assert.match(stderr, /nothing ran/u);
  });

  test(`a failed sudo call stops ${command} as a sudo failure, not as a missing refresh script`, () => {
    const { status, calls, stderr } = run([command, "relomy/dk_results"], {
      FAKE_SCRIPT_STATUS: "1",
    });
    assert.equal(status, 1);
    assert.equal(calls.length, 1);
    assert.match(stderr, /password is required/u);
    assert.match(stderr, /could not run as the factory user/u);
    assert.doesNotMatch(stderr, /no scripts\/factory-checkout-refresh/u);
    assert.match(stderr, /nothing ran/u);
  });
}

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
    // The refresh needs the App settings, so onboarding does too.
    [["onboard", "relomy/dk_results"], { FACTORY_APP_KEY_FILE: "" }],
  ] as [string[], NodeJS.ProcessEnv][]) {
    const { status, calls } = run(args, env);
    assert.notEqual(status, 0, args.join(" "));
    assert.deepEqual(calls, [], args.join(" "));
  }
});

// The README tells operators to run the wrapper directly, which needs the execute bit. Tests spawn `bash <wrapper>`,
// so only the index mode catches a lost bit. The index is read, not the file system, which ignores modes on some hosts.
test("the wrapper is committed as an executable file", () => {
  const result = spawnSync("git", ["ls-files", "-s", "--", wrapper], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^100755 /);
});
