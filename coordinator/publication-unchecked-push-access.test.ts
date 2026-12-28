// An unchecked push that fails or is killed at its limit leaves GitHub access open: the run has already ended, and it
// still has to post its report, which names the commits and says the push failed (docs/coordinator/writer-identity.md).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitPublisher } from "./publication.ts";
import { fixture } from "./publication-independent-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("a failed unchecked push throws and does not end GitHub access", async (t) => {
  const f = await fixture(t);
  git(f.source, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const head = await f.commitInRun("two\n");
  const realGit = execFileSync("/usr/bin/which", ["git"]).toString().trim();
  const bin = await mkdtemp(join(tmpdir(), "unchecked-push-access-"));
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = push ]; then echo 'remote: refused' >&2; exit 1; fi\nexec ${realGit} "$@"\n`,
    { mode: 0o700 },
  );
  const rejected: (string | undefined)[] = [];
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  const publisher = createGitPublisher({
    secrets: () => [],
    repositoryPath: f.source,
    diagnosticsDirectory: undefined,
    access: {
      assertActive: () => {},
      reject(message?: string) {
        rejected.push(message);
        return new Error(message ?? "rejected");
      },
    },
  });
  await assert.rejects(
    publisher.pushUnchecked({
      branch: "factory/issue-8",
      commit: head,
      expectedRemoteSha: f.startingCommit,
      runRepository: f.runRepository,
      timeoutMs: 30_000,
    }),
    /git push; category=process-exit; exit=1/u,
  );
  assert.deepEqual(rejected, []);
});
