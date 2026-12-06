// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { createGitPublisher } from "./publication.ts";
import { fixture } from "./publication-validation-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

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
      "https://github.com/example/fixture.git"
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
      { mode: 0o700 }
    );
    const controller = new AbortController();
    const diagnosticsDirectory = join(f.root, "diagnostics");
    const publisher = createGitPublisher({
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
            `${reason}; git push; category=process-exit; exit=128; pre-push=absent; hook-exit=unknown; hook-signal=unknown; push-output=${join(diagnosticsDirectory, "push-output-tail.log")}`
          );
          assert.equal(controller.signal.reason, error);
          assert.equal(error.cause, undefined);
          assert.deepEqual(Object.keys(error), []);
          return true;
        }
      );
      assert.match(
        await readFile(
          join(diagnosticsDirectory, "push-output-tail.log"),
          "utf8"
        ),
        /fixture-secret-stderr/u
      );
    } finally {
      process.env.PATH = previous;
    }
  });
}
