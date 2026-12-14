// prepare-product-ci.sh: a signal at each launch and handoff point stops the work, a failed or unknown clone or
// supervisor start leaves only what it should, and the checkout credential reaches the clone only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { psTest } from "./task-workspace-fixture.ts";

// Inject a signal at shell statement boundaries that cannot be reached reliably
// by waiting for a child to announce it has already started.
for (const [stage, needle] of [
  [
    "before clone launch",
    'PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/clone-product.ts"',
  ],
  [
    "before supervisor launch",
    '  PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/task-workspace.mjs"',
  ],
  ["clone PID handoff", "clone=$!"],
  ["supervisor PID handoff", "  supervisor=$!"],
] satisfies [string, string][]) {
  test(`cancellation at ${stage} stops work before workspace removal`, () => {
    const root = mkdtempSync(join(tmpdir(), "handoff-test-"));
    const bin = join(root, "bin");
    const scripts = join(root, "scripts");
    mkdirSync(bin);
    mkdirSync(scripts);
    for (const name of [
      "clone-product.ts",
      "task-workspace.mjs",
      "manual-product-ci.sh",
      "prepare-handoff.ts",
    ]) {
      copyFileSync(resolve("scripts", name), join(scripts, name));
    }
    const original = readFileSync(
      resolve("scripts/prepare-product-ci.sh"),
      "utf8",
    );
    assert.ok(original.includes(needle));
    writeFileSync(
      join(scripts, "prepare-product-ci.sh"),
      original.replace(needle, () => `kill -TERM $$\n${needle}`),
    );
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n[ "$1" != clone ] || { mkdir "$4"; sleep 1; }\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh\ntouch "$RUNNER_TEMP/product-started"\n`,
      { mode: 0o755 },
    );
    try {
      const result = spawnSync(
        "sh",
        [join(scripts, "prepare-product-ci.sh"), "pin"],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            GITHUB_WORKSPACE: root,
            GITHUB_SERVER_URL: "https://example.test",
            GITHUB_REPOSITORY: "owner/repo",
            PRODUCT_CHECKOUT_TOKEN: "fixture",
          },
          encoding: "utf8",
          timeout: 15000,
        },
      );
      assert.equal(result.status, 143, result.stderr);
      assert.deepEqual(readdirSync(root).sort(), ["bin", "scripts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("unknown clone state retains the workspace and cannot verify cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-unknown-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), "#!/bin/sh\nkill -KILL $$\n", {
    mode: 0o755,
  });
  try {
    const result = spawnSync(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "fixture",
        },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Clone state unknown; retained workspace/);
    assert.equal(
      readdirSync(root).filter((name) => name.startsWith("product-ci-")).length,
      1,
    );
    const verification = spawnSync(
      process.execPath,
      [
        resolve("scripts/verify-workspace.mjs"),
        join(root, "missing-record"),
        "123.1",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(verification.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

psTest("workflow hands checkout credentials to clone only", () => {
  const root = mkdtempSync(join(tmpdir(), "credential-test-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n[ "$1" != clone ] || { [ -n "$GIT_CONFIG_VALUE_0" ] || exit 8; mkdir "$4"; }\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "npm"),
    '#!/bin/sh\n[ -z "${PRODUCT_CHECKOUT_TOKEN:-}" ] && [ -z "${GIT_CONFIG_VALUE_0:-}" ] || exit 9\nparent=$(ps -o ppid= -p "$PPID" | tr -d " ")\nps eww -p "$PPID" -p "$parent"\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh\ncase "$1" in *task-workspace.mjs) [ -z "\${PRODUCT_CHECKOUT_TOKEN:-}" ] || exit 9;; esac\n[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"\n`,
    { mode: 0o755 },
  );
  try {
    const result = spawnSync(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "unique-canary-token-82457",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /task-workspace\.mjs/);
    assert.match(result.stdout, /manual-product-ci\.sh/);
    assert.doesNotMatch(
      result.stdout,
      /unique-canary-token-82457|PRODUCT_CHECKOUT_TOKEN|GIT_CONFIG_VALUE_0/,
    );
    assert.deepEqual(readdirSync(root), ["bin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clone failure and supervisor startup failure remove only the allocated workspace", () => {
  for (const fail of ["clone", "supervisor"]) {
    const root = mkdtempSync(join(tmpdir(), "prepare-failure-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(root, "unrelated"), "keep");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n${fail === "clone" ? "exit 7" : 'mkdir "$4"'}\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\ncase "$1" in *task-workspace.mjs) exit 127;; esac\nexec ${process.execPath} "$@"\n`,
      { mode: 0o755 },
    );
    try {
      const result = spawnSync(
        "sh",
        [resolve("scripts/prepare-product-ci.sh"), "pin"],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            GITHUB_WORKSPACE: process.cwd(),
            GITHUB_SERVER_URL: "https://example.test",
            GITHUB_REPOSITORY: "owner/repo",
            PRODUCT_CHECKOUT_TOKEN: "fixture",
          },
          encoding: "utf8",
        },
      );
      assert.notEqual(result.status, 0);
      assert.deepEqual(readdirSync(root).sort(), ["bin", "unrelated"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
