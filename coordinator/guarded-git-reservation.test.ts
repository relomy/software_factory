// A reservation push or `ls-remote` fails with its closed message and leaves GitHub access open on every failure path of
// the guard, where any other failed push or `ls-remote` ends access (docs/coordinator/writer-identity.md).
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGuardedGit } from "./publication.ts";

const GITHUB = "https://github.com/example/fixture.git";

// A `git` that fails every push and `ls-remote`, and a guard whose access records each `reject`.
async function guard(wait: () => Promise<void> = async () => {}) {
  const bin = await mkdtemp(join(tmpdir(), "guarded-git-"));
  await writeFile(
    join(bin, "git"),
    "#!/bin/sh\necho 'remote: refused' >&2\nexit 1\n",
    { mode: 0o700 },
  );
  const rejected: (string | undefined)[] = [];
  const access = {
    env: {},
    assertActive: () => {},
    reject(message?: string) {
      rejected.push(message);
      return new Error(message ?? "rejected");
    },
  };
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  const run = createGuardedGit({
    repositoryPath: bin,
    remote: "origin",
    env: {},
    access,
    diagnosticsDirectory: undefined,
    secrets: () => [],
    wait,
  });
  return {
    run,
    rejected,
    restore: () => {
      process.env.PATH = previous;
    },
  };
}

const reservation = { transport: "reservation" } as const;

test("a failed reservation push and ls-remote leave access open", async () => {
  const { run, rejected, restore } = await guard();
  try {
    await assert.rejects(
      run(["push", GITHUB, "HEAD:refs/heads/x"], undefined, reservation),
      /git push; category=process-exit; exit=1/u,
    );
    await assert.rejects(
      run(["ls-remote", GITHUB, "refs/heads/x"], undefined, reservation),
      /git ls-remote; category=process-exit; exit=1/u,
    );
    assert.deepEqual(rejected, []);
  } finally {
    restore();
  }
});

test("a reservation to a destination that is not a GitHub HTTPS URL leaves access open", async () => {
  const { run, rejected, restore } = await guard();
  try {
    await assert.rejects(
      run(
        ["push", "git@github.com:example/fixture.git", "HEAD:refs/heads/x"],
        undefined,
        reservation,
      ),
      /not a GitHub HTTPS URL/u,
    );
    assert.deepEqual(rejected, []);
  } finally {
    restore();
  }
});

test("a reservation ls-remote whose wait is cancelled leaves access open", async () => {
  const { run, rejected, restore } = await guard(() =>
    Promise.reject(new Error("aborted")),
  );
  try {
    await assert.rejects(
      run(["ls-remote", GITHUB, "refs/heads/x"], undefined, reservation),
      /git ls-remote; category=process-exit; exit=1/u,
    );
    assert.deepEqual(rejected, []);
  } finally {
    restore();
  }
});

test("an ordinary push to a destination that is not a GitHub HTTPS URL still ends access", async () => {
  const { run, rejected, restore } = await guard();
  try {
    await assert.rejects(
      run(["push", "git@github.com:example/fixture.git", "HEAD:refs/heads/x"]),
    );
    assert.equal(rejected.length, 1);
  } finally {
    restore();
  }
});
