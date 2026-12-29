// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ERROR_EXCERPT_LIMIT } from "./error-output.ts";
import { checkCommitHooks, checkCommitMessage } from "./hook-gate.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const gitEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function gitWithHookEnv(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function withRepo(body: (root: string, base: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-hook-gate-"));
  try {
    createScratchRepo(root);
    await writeFile(join(root, "README.md"), "base\n");
    gitWithHookEnv(root, "add", ".");
    gitWithHookEnv(root, "commit", "-q", "-m", "base");
    await body(root, gitWithHookEnv(root, "rev-parse", "HEAD"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function installHook(root: string, name: string, script: string) {
  const dir = join(root, ".git", "hooks");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(dir, name), 0o755);
}

const subjectHook =
  'grep -q "^feat: " "$1" || { echo "subject must start with feat:"; exit 1; }';

async function commitFile(
  root: string,
  file: string,
  message: string,
  extra: string[] = [],
) {
  await writeFile(join(root, file), `${file}\n`);
  gitWithHookEnv(root, "add", file);
  gitWithHookEnv(root, "commit", "-q", ...extra, "-m", message);
  return gitWithHookEnv(root, "rev-parse", "HEAD");
}

test("a repository without hooks has no bypass", async () => {
  await withRepo(async (root, base) => {
    const head = await commitFile(root, "a.txt", "anything");
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.deepEqual(result, {
      detected: false,
      evidence: [],
      hookChanges: [],
    });
  });
});

test("a commit the repo's hooks accept is not a bypass", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    const head = await commitFile(root, "a.txt", "feat: add a");
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.equal(result.detected, false);
  });
});

test("the hook gate keeps host Langfuse configuration out of repository hooks", async () => {
  await withRepo(async (root, base) => {
    const head = await commitFile(root, "a.txt", "feat: add a");
    // Install after committing so only the public gate executes this hook.
    await installHook(
      root,
      "commit-msg",
      'if env | grep -q "^LANGFUSE_"; then echo "telemetry environment exposed"; exit 1; fi',
    );
    const configuration = {
      LANGFUSE_ENABLED: "1",
      LANGFUSE_BASE_URL: "https://telemetry.example.invalid",
      LANGFUSE_PUBLIC_KEY: "synthetic-public-key",
      LANGFUSE_SECRET_KEY: "synthetic-secret-sentinel",
      LANGFUSE_EXTRA_SENTINEL: "synthetic-extra-value",
    };
    const previous = Object.fromEntries(
      Object.keys(configuration).map((key) => [key, process.env[key]]),
    );
    try {
      Object.assign(process.env, configuration);
      assert.deepEqual(
        await checkCommitHooks({ repositoryPath: root, base, head }),
        { detected: false, evidence: [], hookChanges: [] },
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

test("a commit the commit-msg hook rejects is a bypass with evidence", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    const head = await commitFile(root, "a.txt", "RALPH: add a", [
      "--no-verify",
    ]);
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.equal(result.detected, true);
    assert.equal(result.evidence.length, 1);
    assert.match(result.evidence[0]!, new RegExp(head));
    assert.match(result.evidence[0]!, /commit-msg/);
    assert.match(result.evidence[0]!, /subject must start with feat:/);
  });
});

test("a commit the pre-commit hook rejects on its diff is a bypass", async () => {
  await withRepo(async (root, base) => {
    await installHook(
      root,
      "pre-commit",
      'test ! -e bad.txt || { echo "bad.txt is forbidden"; exit 1; }',
    );
    const head = await commitFile(root, "bad.txt", "add bad", ["--no-verify"]);
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.equal(result.detected, true);
    assert.match(result.evidence[0]!, /pre-commit/);
    assert.match(result.evidence[0]!, /bad\.txt is forbidden/);
  });
});

test("every commit in the range is checked and only the offending one is reported", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    const good = await commitFile(root, "a.txt", "feat: add a");
    const bad = await commitFile(root, "b.txt", "oops", ["--no-verify"]);
    const result = await checkCommitHooks({
      repositoryPath: root,
      base,
      head: bad,
    });
    assert.equal(result.evidence.length, 1);
    assert.match(result.evidence[0]!, new RegExp(bad));
    assert.doesNotMatch(result.evidence[0]!, new RegExp(good));
  });
});

// Hooks tracked in the tree and pointed at by the source repo's `core.hooksPath`: the model can edit them in its commits.
async function withTrackedHooks(
  body: (root: string, base: string) => Promise<void>,
) {
  await withRepo(async (root) => {
    await mkdir(join(root, ".githooks"), { recursive: true });
    await writeFile(
      join(root, ".githooks", "commit-msg"),
      `#!/bin/sh\n${subjectHook}\n`,
    );
    await chmod(join(root, ".githooks", "commit-msg"), 0o755);
    gitWithHookEnv(root, "config", "core.hooksPath", ".githooks");
    gitWithHookEnv(root, "add", ".");
    gitWithHookEnv(root, "commit", "-q", "-m", "feat: tracked hooks");
    await body(root, gitWithHookEnv(root, "rev-parse", "HEAD"));
  });
}

test("a model commit that edits a tracked hook is flagged, and the gate still runs the starting-commit hook", async () => {
  await withTrackedHooks(async (root, base) => {
    await writeFile(
      join(root, ".githooks", "commit-msg"),
      "#!/bin/sh\nexit 0\n",
    );
    gitWithHookEnv(root, "add", ".githooks");
    gitWithHookEnv(root, "commit", "-q", "-m", "oops weakened hook");
    const head = gitWithHookEnv(root, "rev-parse", "HEAD");
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.equal(result.detected, true);
    assert.match(result.evidence[0]!, /subject must start with feat:/);
    assert.deepEqual(result.hookChanges, [
      { commit: head, paths: [".githooks/commit-msg"] },
    ]);
  });
});

test("a bypass in a review commit after clean implementation commits is caught", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    await commitFile(root, "a.txt", "feat: implementation");
    const review = await commitFile(root, "b.txt", "review tweak", [
      "--no-verify",
    ]);
    const result = await checkCommitHooks({
      repositoryPath: root,
      base,
      head: review,
    });
    assert.equal(result.detected, true);
    assert.equal(result.evidence.length, 1);
    assert.match(result.evidence[0]!, new RegExp(review));
  });
});

test("a clean range with tracked hooks passes with no hook changes", async () => {
  await withTrackedHooks(async (root, base) => {
    await commitFile(root, "a.txt", "feat: add a");
    const head = await commitFile(root, "b.txt", "feat: add b");
    const result = await checkCommitHooks({ repositoryPath: root, base, head });
    assert.deepEqual(result, {
      detected: false,
      evidence: [],
      hookChanges: [],
    });
  });
});

test("a commit message the commit-msg hook rejects is returned with its output", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    const rejection = await checkCommitMessage({
      repositoryPath: root,
      base,
      message: "Unify loaders (#1)",
    });
    assert.equal(rejection.outcome, "rejected");
    assert.match(
      rejection.outcome === "rejected" ? rejection.output : "",
      /subject must start with feat:/u,
    );
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "feat: unify loaders",
      }),
      { outcome: "passed" },
    );
  });
});

test("a commit-msg hook that rejects with a flood of output yields a bounded rejection", async () => {
  await withRepo(async (root, base) => {
    await installHook(
      root,
      "commit-msg",
      'yes "rejected line of hook output" | head -n 1000; exit 1',
    );
    const rejection = await checkCommitMessage({
      repositoryPath: root,
      base,
      message: "anything",
    });
    assert.equal(rejection.outcome, "rejected");
    assert.ok(
      rejection.outcome === "rejected" &&
        rejection.output.length <= ERROR_EXCERPT_LIMIT,
    );
  });
});

test("a commit-msg hook that rejects with no output still rejects", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", "exit 1");
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "anything",
      }),
      { outcome: "rejected", output: "" },
    );
  });
});

test("a commit-msg hook that is killed by a signal is a failure, not a rejection", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", "kill -9 $$");
    await assert.rejects(
      checkCommitMessage({ repositoryPath: root, base, message: "anything" }),
      /commit-msg hook.*SIGKILL/u,
    );
  });
});

test("a commit-msg hook that cannot be started is a failure, not a rejection", async () => {
  await withRepo(async (root, base) => {
    const hook = join(root, ".git", "hooks", "commit-msg");
    await mkdir(join(root, ".git", "hooks"), { recursive: true });
    await writeFile(hook, "#!/nonexistent/interpreter\n");
    await chmod(hook, 0o755);
    await assert.rejects(
      checkCommitMessage({ repositoryPath: root, base, message: "anything" }),
      /commit-msg hook.*(ENOENT|ENOEXEC)/u,
    );
  });
});

test("a commit-msg hook that names a missing interpreter through env is a failure, not a rejection", async () => {
  await withRepo(async (root, base) => {
    await installHook(
      root,
      "commit-msg",
      "exec /usr/bin/env nonexistent-interpreter",
    );
    await assert.rejects(
      checkCommitMessage({ repositoryPath: root, base, message: "anything" }),
      /commit-msg hook could not run.*nonexistent-interpreter.*No such file or directory/u,
    );
  });
});

test("a commit-msg hook that exits 127 by itself still rejects the title", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", "echo 'lint: not found'; exit 127");
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "anything",
      }),
      { outcome: "rejected", output: "lint: not found" },
    );
  });
});

test("a commit message is not checked when the repository has no commit-msg hook", async () => {
  await withRepo(async (root, base) => {
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "anything",
      }),
      { outcome: "not-checked" },
    );
  });
});

for (const [label, script, cause] of [
  ["cannot be started", "#!/nonexistent/interpreter\n", /ENOENT|ENOEXEC/u],
  ["is killed by a signal", "#!/bin/sh\nkill -9 $$\n", /SIGKILL/u],
  [
    "names a missing interpreter through env",
    "#!/usr/bin/env nonexistent-interpreter\n",
    /nonexistent-interpreter.*No such file or directory/u,
  ],
] as const) {
  for (const name of ["commit-msg", "pre-commit"]) {
    test(`a ${name} hook that ${label} fails the gate and is not a bypass`, async () => {
      await withRepo(async (root, base) => {
        const head = await commitFile(root, "a.txt", "feat: add a");
        const hook = join(root, ".git", "hooks", name);
        await mkdir(join(root, ".git", "hooks"), { recursive: true });
        await writeFile(hook, script);
        await chmod(hook, 0o755);
        await assert.rejects(
          checkCommitHooks({ repositoryPath: root, base, head }),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes(`The ${name} hook`) &&
            cause.test(error.message),
        );
      });
    });
  }
}

// A stand-in for the Seatbelt checkout of the starting commit: `rejects` is the message prefix the hook demands.
function trackedHook(rule?: string) {
  const messages: string[] = [];
  const startTreeHook = {
    async checkMessage(message: string) {
      messages.push(message);
      if (rule === undefined) return { outcome: "not-checked" as const };
      return message.startsWith(rule)
        ? { outcome: "passed" as const }
        : { outcome: "rejected" as const, output: `needs ${rule}` };
    },
    async close() {},
  };
  return { messages, startTreeHook };
}

test("a tracked commit-msg hook judges the title although no hook is configured", async () => {
  await withRepo(async (root, base) => {
    const { startTreeHook } = trackedHook("feat: ");
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "Unify loaders",
        startTreeHook,
      }),
      { outcome: "rejected", output: "needs feat: " },
    );
    assert.deepEqual(
      await checkCommitMessage({
        repositoryPath: root,
        base,
        message: "feat: unify loaders",
        startTreeHook,
      }),
      { outcome: "passed" },
    );
  });
});

test("a target with no tracked commit-msg hook falls back to the configured one", async () => {
  await withRepo(async (root, base) => {
    await installHook(root, "commit-msg", subjectHook);
    const { startTreeHook } = trackedHook();
    const verdict = await checkCommitMessage({
      repositoryPath: root,
      base,
      message: "Unify loaders",
      startTreeHook,
    });
    assert.equal(verdict.outcome, "rejected");
  });
});

test("the gate reports a --no-verify commit the tracked commit-msg hook rejects", async () => {
  await withRepo(async (root, base) => {
    const bad = await commitFile(root, "a.txt", "Unify loaders", [
      "--no-verify",
    ]);
    await commitFile(root, "b.txt", "feat: fine", ["--no-verify"]);
    const head = gitWithHookEnv(root, "rev-parse", "HEAD");
    const { messages, startTreeHook } = trackedHook("feat: ");
    const result = await checkCommitHooks({
      repositoryPath: root,
      base,
      head,
      startTreeHook,
    });
    assert.equal(result.detected, true);
    assert.deepEqual(result.evidence, [
      `${bad}: commit-msg rejects this commit: needs feat: `,
    ]);
    assert.deepEqual(messages, ["Unify loaders", "feat: fine"]);
  });
});

test("a tracked hook that cannot run fails the gate instead of reporting a bypass", async () => {
  await withRepo(async (root, base) => {
    await commitFile(root, "a.txt", "feat: x", ["--no-verify"]);
    const head = gitWithHookEnv(root, "rev-parse", "HEAD");
    await assert.rejects(
      checkCommitHooks({
        repositoryPath: root,
        base,
        head,
        startTreeHook: {
          async checkMessage() {
            throw new Error("The .husky/commit-msg hook could not run: tool");
          },
          async close() {},
        },
      }),
      /could not run: tool/u,
    );
  });
});
