// prepare-product-ci.sh during the clone: the authenticated clone keeps no credential in git config, and
// cancellation mid-clone removes the allocated workspace.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

test("authenticated clone does not persist its header or token in git config", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-config-"));
  const bin = join(root, "bin");
  const source = createScratchRepo(join(root, "source.git"), { bare: true });
  mkdirSync(bin);
  const git = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = clone ]; then\n  [ -n "$GIT_CONFIG_VALUE_0" ] || exit 8\n  exec "${git}" clone --no-checkout "$SOURCE_REPO" "$4"\nfi\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\n"${git}" config --local --list\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh\n[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"\n`,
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
          SOURCE_REPO: source,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "unique-clone-secret",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /remote\.origin\.url=/);
    assert.doesNotMatch(
      result.stdout,
      /extraheader|unique-clone-secret|AUTHORIZATION/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancellation during clone removes the allocated workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "prepare-cancel-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    '#!/bin/sh\nprintf "clone-ready\\n"\nexec sleep 60\n',
    { mode: 0o755 },
  );
  const child = spawn("sh", [resolve("scripts/prepare-product-ci.sh"), "pin"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_SERVER_URL: "https://example.test",
      GITHUB_REPOSITORY: "owner/repo",
      PRODUCT_CHECKOUT_TOKEN: "fixture",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((fulfill, reject) => {
      child.stdout.once("data", fulfill);
      child.once("exit", () => reject(new Error("clone did not start")));
    });
    const ended = new Promise((fulfill) => child.once("close", fulfill));
    child.kill("SIGTERM");
    assert.equal(await ended, 143);
    assert.deepEqual(readdirSync(root), ["bin"]);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
