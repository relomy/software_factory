// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { createGitPublisher } from "./publication.ts";
import { fixture, ref } from "./publication-validation-fixtures.ts";
import { OUTPUT_LIMIT } from "./push-output.ts";
import { uvFetchDiagnostic } from "./uv-fetch-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

async function publication(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  const hooks = join(f.repo, ".git", "hooks");
  const diagnosticsDirectory = join(f.root, "diagnostics");
  const publisher = createGitPublisher({
    secrets: () => [],
    repositoryPath: f.source,
    repo: undefined,
    access: undefined,
    diagnosticsDirectory,
  });
  return {
    ...f,
    hooks,
    diagnosticsDirectory,
    publish: (setupCommands: string[] = []) =>
      publisher.publishBranch({
        branch: "factory/issue-8",
        commit: f.commitInRun(),
        startingCommit: f.startingCommit,
        runRepository: f.runRepository,
        setupCommands,
      }),
    assertUnpublished() {
      assert.equal(git(f.remote, "for-each-ref", ref), "");
    },
  };
}

test("publication setup suppresses npm lifecycle scripts and pre-push runs them", async (t) => {
  const f = await publication(t);
  await writeFile(
    join(f.repo, "package.json"),
    JSON.stringify({
      scripts: {
        pretest: "echo pretest-rejected >&2 && exit 13",
        test: "true",
      },
    }),
  );
  git(f.repo, "add", "package.json");
  await writeFile(join(f.hooks, "pre-push"), "#!/bin/sh\nexec npm test\n", {
    mode: 0o700,
  });
  await assert.rejects(f.publish(["npm test"]), /pre-push hook exited/u);
  assert.match(
    await readFile(
      join(f.diagnosticsDirectory, "push-hook-output-tail.log"),
      "utf8",
    ),
    /pretest-rejected/u,
  );
  f.assertUnpublished();
});

test("a hinted setup failure retains a private redacted tail after validation cleanup", async (t) => {
  const f = await publication(t);
  await writeFile(
    join(f.repo, "fail-setup.mjs"),
    `console.error("x".repeat(${OUTPUT_LIMIT * 2}));
console.error("checkout=" + process.cwd());
console.error("Authorization: synthetic-secret");
console.error(${JSON.stringify(uvFetchDiagnostic("https://github.com/example/dependency.git"))});
process.exit(3);
`,
  );
  git(f.repo, "add", "fail-setup.mjs");
  const path = join(
    f.diagnosticsDirectory,
    "publication-setup-output-tail.log",
  );
  await assert.rejects(f.publish(["node fail-setup.mjs"]), (error: Error) => {
    assert.match(error.message, /Setup command failed.*exit code 3/u);
    assert.match(
      error.message,
      /uv could not fetch GitHub repository example\/dependency/u,
    );
    assert.ok(error.message.includes(path));
    assert.doesNotMatch(error.message, /raw-output-fixture|synthetic-secret/u);
    assert.equal(error.cause, undefined);
    return true;
  });
  const output = await readFile(path, "utf8");
  assert.match(output, /raw-output-fixture/u);
  assert.match(output, /Authorization: \[REDACTED\]/u);
  assert.doesNotMatch(output, /synthetic-secret/u);
  const checkout = /^checkout=(.+)$/mu.exec(output)?.[1];
  assert.ok(checkout);
  await assert.rejects(stat(checkout), { code: "ENOENT" });
  const log = await stat(path);
  assert.ok(log.size <= OUTPUT_LIMIT);
  assert.equal(log.mode & 0o777, 0o600);
  assert.equal((await stat(f.diagnosticsDirectory)).mode & 0o777, 0o700);
  f.assertUnpublished();
});

test("publication preserves native pre-push helpers and their executable modes", async (t) => {
  const f = await publication(t);
  await mkdir(join(f.hooks, "support"));
  await writeFile(
    join(f.hooks, "support", "check"),
    '#!/bin/sh\ntest "$(cat package-marker)" = ready\n',
    { mode: 0o700 },
  );
  await writeFile(
    join(f.hooks, "pre-push"),
    '#!/bin/sh\nexec "$(dirname "$0")/support/check"\n',
    { mode: 0o700 },
  );
  await writeFile(join(f.repo, "package-marker"), "ready\n");
  git(f.repo, "add", "package-marker");
  await f.publish();
  assert.equal(
    git(f.remote, "rev-parse", ref),
    git(f.repo, "rev-parse", "HEAD"),
  );
});

// Publication validation resolves Git through macOS Command Line Tools (`xcrun`,
// coordinator/host-git-tool.ts), so like its neighbours this runs only where
// Seatbelt does: it throws "spawnSync /usr/bin/xcrun ENOENT" on Linux before the
// hook check.
test("publication refuses native hook trees containing symlinks", async (t) => {
  const f = await publication(t);
  await writeFile(join(f.hooks, "pre-push"), "#!/bin/sh\nexit 0\n", {
    mode: 0o700,
  });
  await symlink(f.source, join(f.hooks, "linked"));
  await assert.rejects(f.publish(), /native hooks.*symlink/u);
  f.assertUnpublished();
});
