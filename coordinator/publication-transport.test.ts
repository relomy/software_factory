// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { createGitPublisher } from "./publication.ts";
import { fixture } from "./publication-validation-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const INSTALLATION_TOKEN = "ghs_AbCdEfGhIjKlMnOpQrStUvWz0123456789";
const CREDENTIAL_URL = `https://x-access-token:${INSTALLATION_TOKEN}@github.com/example/fixture.git`;

// A fixture whose validated (`--porcelain --no-verify`) push writes `stderr` and exits with `exit`.
async function validatedPushFixture(
  t: Parameters<typeof fixture>[0],
  stderr: string,
  exit: number,
) {
  const f = await fixture(t);
  git(
    f.source,
    "remote",
    "set-url",
    "origin",
    "https://github.com/example/fixture.git",
  );
  const bin = join(f.root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "ls-remote") process.exit(0);
if (args[0] === "push" && args.includes("--porcelain") && args.includes("--no-verify")) {
  console.error(${JSON.stringify(stderr)});
  console.log("fixture-secret-stdout");
  process.exit(${exit});
}
if (args[0] === "push") process.exit(93);
process.exit(spawnSync("/usr/bin/git", args, {stdio: "inherit"}).status ?? 1);
`,
    { mode: 0o700 },
  );
  const controller = new AbortController();
  const diagnosticsDirectory = join(f.root, "diagnostics");
  const publisher = createGitPublisher({
    secrets: () => [],
    repositoryPath: f.source,
    repo: undefined,
    diagnosticsDirectory,
    access: {
      assertActive: () => controller.signal.throwIfAborted(),
      reject(detail: string) {
        const error = new Error(detail);
        controller.abort(error);
        return error;
      },
    },
  });
  const publish = async () => {
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      return await publisher.publishBranch({
        branch: "factory/issue-8",
        commit: f.commitInRun(),
        startingCommit: f.startingCommit,
        runRepository: f.runRepository,
      });
    } finally {
      process.env.PATH = previous;
    }
  };
  return { publish, diagnosticsDirectory };
}

test("a rejected validated push stores redacted stderr", async (t) => {
  const { publish, diagnosticsDirectory } = await validatedPushFixture(
    t,
    `remote: rejected ${INSTALLATION_TOKEN}\nfatal: unable to access '${CREDENTIAL_URL}/'\nAuthorization: Bearer header-secret ${CREDENTIAL_URL}`,
    1,
  );
  await assert.rejects(publish(), /push-output=/u);
  const output = await readFile(
    join(diagnosticsDirectory, "push-output-tail.log"),
    "utf8",
  );
  assert.match(output, /remote: rejected \[REDACTED\]/u);
  assert.match(
    output,
    /fatal: unable to access 'https:\/\/\[REDACTED\]@github\.com/u,
  );
  for (const secret of ["ghs_", "x-access-token", "header-secret", "stdout"])
    assert.ok(!output.includes(secret), `${secret} survived`);
});

test("a successful validated push stores no stderr", async (t) => {
  const { publish, diagnosticsDirectory } = await validatedPushFixture(
    t,
    `remote: accepted ${INSTALLATION_TOKEN}`,
    0,
  );
  await publish();
  await assert.rejects(
    readFile(join(diagnosticsDirectory, "push-output-tail.log")),
    { code: "ENOENT" },
  );
});

for (const [stderr, reason] of [
  ["The requested URL returned error: 403", "HTTP status 403"],
  ["fatal: Authentication failed", "credential rejection"],
]) {
  test(`independent unattended push retains ${reason} without raw output`, async (t) => {
    const f = await fixture(t);
    git(
      f.source,
      "remote",
      "set-url",
      "origin",
      "https://github.com/example/fixture.git",
    );
    const bin = join(f.root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "ls-remote") process.exit(0);
if (args[0] === "push" && args.includes("--porcelain") && args.includes("--no-verify")) {
  console.error(${JSON.stringify(stderr)} + " fixture-secret-stderr");
  console.log("fixture-secret-stdout");
  process.exit(128);
}
if (args[0] === "push") process.exit(93);
process.exit(spawnSync("/usr/bin/git", args, {stdio: "inherit"}).status ?? 1);
`,
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const diagnosticsDirectory = join(f.root, "diagnostics");
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: f.source,
      repo: undefined,
      diagnosticsDirectory,
      access: {
        assertActive: () => controller.signal.throwIfAborted(),
        reject(detail: string) {
          const error = new Error(detail);
          controller.abort(error);
          return error;
        },
      },
    });
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      await assert.rejects(
        publisher.publishBranch({
          branch: "factory/issue-8",
          commit: f.commitInRun(),
          startingCommit: f.startingCommit,
          runRepository: f.runRepository,
        }),
        (error) => {
          assert.ok(error instanceof Error);
          assert.equal(
            error.message,
            `${reason}; git push; category=process-exit; exit=128; pre-push=absent; hook-exit=unknown; hook-signal=unknown; push-output=${join(diagnosticsDirectory, "push-output-tail.log")}`,
          );
          assert.equal(controller.signal.reason, error);
          assert.equal(error.cause, undefined);
          assert.deepEqual(Object.keys(error), []);
          return true;
        },
      );
      assert.match(
        await readFile(
          join(diagnosticsDirectory, "push-output-tail.log"),
          "utf8",
        ),
        /fixture-secret-stderr/u,
      );
    } finally {
      process.env.PATH = previous;
    }
  });
}
