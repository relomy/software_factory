// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { inspect } from "node:util";
import { publishDraftPullRequest } from "./publication.ts";
import { fixture, ref } from "./publication-independent-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
test("publishes the approved head from independent storage to the resolved remote and leaves the source unchanged", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const before = f.sourceSnapshot();
  assert.equal(
    await f.publisher.remoteBranchSha({
      branch: "factory/issue-8",
      runRepository: f.runRepository,
    }),
    null
  );
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.deepEqual(f.sourceSnapshot(), before);
  assert.throws(() => git(f.source, "cat-file", "-e", `${head}^{commit}`));
  assert.equal(git(f.repo, "remote"), "");
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("the pre-push hook runs against a clean checkout of the approved head, not model task files", async (t) => {
  const f = await fixture(t, {
    hook: '#!/bin/sh\ntest -z "$(git status --porcelain)" && test "$(cat f.txt)" = two\n',
  });
  const head = await f.commitInRun("two\n");
  await writeFile(join(f.repo, "dirty.txt"), "uncommitted model file\n");
  await writeFile(join(f.repo, "f.txt"), "dirty edit\n");
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(await readFile(join(f.repo, "f.txt"), "utf8"), "dirty edit\n");
});
test("the repository's setup runs in the publication checkout before the pre-push hook, without the writer credential", async (t) => {
  const f = await fixture(t, {
    ignore: "deps/\nseen-token",
    hook: '#!/bin/sh\ntest "$(cat deps/installed)" = "$(git rev-parse HEAD)|unset" && /bin/sh -c \'test -z "$FACTORY_WRITER_TOKEN"\'\n',
  });
  const head = await f.commitInRun("two\n");
  const credential = join(f.root, "writer-credential");
  await writeFile(credential, "synthetic secret", { mode: 0o600 });
  process.env.FACTORY_WRITER_TOKEN = "writer-secret";
  t.after(() => {
    delete process.env.FACTORY_WRITER_TOKEN;
  });
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      `! ( : < '${credential}' )`,
      "mkdir deps",
      'printf "%s|%s" "$(git rev-parse HEAD)" "${FACTORY_WRITER_TOKEN-unset}" > deps/installed',
    ],
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("setup sees an allowlisted environment with package lifecycle scripts disabled", async (t) => {
  const f = await fixture(t, {
    ignore: "seen-env",
    hook: '#!/bin/sh\ntest "$(cat seen-env)" = "true|true|unset|git-on-path|inside-root|700|writable"\n',
  });
  const head = await f.commitInRun("two\n");
  process.env.UNRELATED_SECRET = "operator-secret";
  process.env.npm_config_ignore_scripts = "false";
  process.env.pnpm_config_ignore_scripts = "false";
  t.after(() => {
    delete process.env.pnpm_config_ignore_scripts;
    delete process.env.UNRELATED_SECRET;
    delete process.env.npm_config_ignore_scripts;
  });
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      'printf "%s|%s|%s|%s|%s|%s|%s" "${npm_config_ignore_scripts-unset}" "${pnpm_config_ignore_scripts-unset}" "${UNRELATED_SECRET-unset}" "$(command -v git >/dev/null && echo git-on-path)" "$(test "${XDG_RUNTIME_DIR#*/factory-validation-}" != "$XDG_RUNTIME_DIR" && echo inside-root)" "$(stat -f %Lp "$XDG_RUNTIME_DIR")" "$(touch "$XDG_RUNTIME_DIR/probe" && echo writable)" > seen-env',
    ],
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
});
function pnpmAvailable() {
  try {
    execFileSync("pnpm", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
test(
  "a real frozen pnpm install runs as setup with /tmp denied, and the pre-push hook sees pnpm's locks under the private XDG_RUNTIME_DIR",
  {
    skip: pnpmAvailable() ? false : "pnpm unavailable",
    timeout: 180_000,
  },
  async (t) => {
    const f = await fixture(t, {
      ignore: "node_modules/",
      hook: [
        "#!/bin/sh",
        'test -n "$XDG_RUNTIME_DIR" || exit 1',
        'test "$(stat -f %Lp "$XDG_RUNTIME_DIR")" = 700 || exit 1',
        'ls "$XDG_RUNTIME_DIR" | grep -q pnpm-store-operation-locks || exit 1',
        "test -d node_modules/dep",
        "",
      ].join("\n"),
    });
    await mkdir(join(f.repo, "vendor", "dep"), { recursive: true });
    await writeFile(
      join(f.repo, "vendor", "dep", "package.json"),
      JSON.stringify({ name: "dep", version: "1.0.0" })
    );
    await writeFile(
      join(f.repo, "package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: { dep: "file:vendor/dep" },
      })
    );
    execFileSync("pnpm", ["install", "--lockfile-only"], { cwd: f.repo });
    git(f.repo, "add", "package.json", "vendor", "pnpm-lock.yaml");
    const head = await f.commitInRun("two\n");
    await f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands: [
        "! ls /tmp 2>/dev/null",
        "pnpm install --frozen-lockfile",
      ],
    });
    assert.equal(git(f.remote, "rev-parse", ref), head);
  }
);
test("a failing setup command blocks publication and names the command", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands: ["echo broken >&2; exit 3"],
    }),
    /Setup command failed in the publication validation sandbox \(exit code 3\): echo broken >&2; exit 3/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("a setup failure exposes only its bounded summary, without the raw subprocess cause", async (t) => {
  const f = await fixture(t);
  const canary = "synthetic-setup-output-canary";
  await writeFile(
    join(f.repo, "setup-failure.mjs"),
    `process.stdout.write(${JSON.stringify(canary)} + "x".repeat(5000)); process.exit(3);\n`
  );
  git(f.repo, "add", "setup-failure.mjs");
  const head = await f.commitInRun("two\n");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands: ["node setup-failure.mjs"],
    }),
    (error: Error) => {
      assert.match(
        error.message,
        /Setup command failed in the publication validation sandbox \(exit code 3\)/
      );
      assert.equal(error.cause, undefined);
      assert.equal(inspect(error, { depth: null }).includes(canary), false);
      return true;
    }
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
});
it("publishDraftPullRequest hands the run's recorded setup commands to the publisher", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const seen: (string[] | undefined)[] = [];
  const publication = {
    git: {
      remoteBranchSha: async () => null,
      publishBranch: async (args: { setupCommands?: string[] }) =>
        seen.push(args.setupCommands),
    },
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async () => ({
        number: 1,
        url: "u",
        draft: true,
      }),
    },
  };
  await assert.rejects(
    publishDraftPullRequest({
      publication,
      task: { id: "issue-8" },
      state: {
        startingCommit: f.startingCommit,
        currentHead: head,
        runRepository: f.runRepository,
        executionConfig: { setupCommands: ["npm run setup"] },
      },
    }),
    /after publishing/u
  );
  assert.deepEqual(seen, [["npm run setup"]]);
});
test("a failing pre-push hook blocks publication and keeps redacted output in a private log", async (t) => {
  const f = await fixture(t, {
    hook: "#!/bin/sh\necho hook-diagnostic >&2\necho Authorization: secret >&2\nexit 1\n",
  });
  const head = await f.commitInRun("two\n");
  const path = join(f.root, "diagnostics", "push-hook-output-tail.log");
  const publish = (setupCommands: string[]) =>
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands,
    });
  await assert.rejects(
    publish(["chmod -x .githooks/pre-push"]),
    /required pre-push hook is unavailable/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  await assert.rejects(
    publish([]),
    (error: Error) =>
      error.message.includes(path) &&
      !/hook-diagnostic|secret/u.test(error.message)
  );
  assert.match(
    await readFile(path, "utf8"),
    /hook-diagnostic\nAuthorization: \[REDACTED\]/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
