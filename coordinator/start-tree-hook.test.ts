// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import plain, { type TestContext } from "node:test";
import { hostGit } from "./host-git.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import {
  createRunStartTreeHook,
  createStartTreeHook,
  hookOutcome,
  hookScript,
  trackedHookOf,
  withHookTimeout,
  hookVerdict,
} from "./start-tree-hook.ts";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// A source checkout whose starting commit tracks `files` (path -> content), with core.hooksPath left as `hooksPath`.
async function target(
  t: TestContext,
  files: Record<string, string>,
  hooksPath?: string,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-start-tree-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = createScratchRepo(join(root, "source"));
  for (const [path, content] of Object.entries(files)) {
    /* oxlint-disable eslint/no-await-in-loop -- Write the fixture files in order. */
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), content);
    await chmod(join(source, path), 0o755);
    /* oxlint-enable eslint/no-await-in-loop */
  }
  git(source, "add", "-A");
  git(
    source,
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=Fixture",
    "commit",
    "--allow-empty",
    "-qm",
    "start",
  );
  if (hooksPath) git(source, "config", "core.hooksPath", hooksPath);
  const startingCommit = git(source, "rev-parse", "HEAD");
  const hook = (setupCommands: string[] = []) => {
    const created = createStartTreeHook({
      sourcePath: source,
      startingCommit,
      setupCommands,
      secrets: () => [],
      createSetupPreparer: privateGitSetup,
      git: hostGit,
    });
    t.after(() => created.close());
    return created;
  };
  return { hook, source, startingCommit };
}

const subjectRule = `#!/bin/sh
grep -q '^feat: ' "$1" || { echo "subject must start with feat:"; exit 1; }
`;

test("a tracked .husky/commit-msg hook judges a title with core.hooksPath at an absent .husky/_", async (t) => {
  const { hook } = await target(
    t,
    { ".husky/commit-msg": subjectRule },
    ".husky/_",
  );
  const startTree = hook();
  const rejected = await startTree.checkMessage("Unify loaders");
  assert.equal(rejected.outcome, "rejected");
  assert.match(
    rejected.outcome === "rejected" ? rejected.output : "",
    /subject must start with feat:/u,
  );
  assert.deepEqual(await startTree.checkMessage("feat: unify loaders"), {
    outcome: "passed",
  });
});

test("a tracked .githooks/commit-msg hook judges a title with core.hooksPath unset", async (t) => {
  const { hook } = await target(t, { ".githooks/commit-msg": subjectRule });
  const startTree = hook();
  assert.equal(
    (await startTree.checkMessage("Unify loaders")).outcome,
    "rejected",
  );
  assert.equal(
    (await startTree.checkMessage("feat: unify loaders")).outcome,
    "passed",
  );
});

test("a hook that needs a tool the target's setup installs accepts a good title and rejects a bad one", async (t) => {
  const { hook } = await target(t, {
    ".husky/commit-msg": 'node_modules/.bin/subject-tool "$1"\n',
  });
  const startTree = hook([
    'mkdir -p node_modules/.bin && printf \'#!/bin/sh\\ngrep -q "^feat: " "$1" || { echo bad subject; exit 1; }\\n\' > node_modules/.bin/subject-tool && chmod +x node_modules/.bin/subject-tool',
  ]);
  assert.equal(
    (await startTree.checkMessage("feat: unify loaders")).outcome,
    "passed",
  );
  const rejected = await startTree.checkMessage("Unify loaders");
  assert.equal(rejected.outcome, "rejected");
});

test("a tracked hook whose tool is missing fails with its name and cause, not a rejection", async (t) => {
  const { hook } = await target(t, {
    ".githooks/commit-msg": '#!/bin/sh\nexec missing-subject-tool "$1"\n',
  });
  await assert.rejects(
    hook().checkMessage("feat: fine"),
    /\.githooks\/commit-msg hook could not run: exit 127/u,
  );
});

test("a tracked hook whose setup fails fails with the hook and the setup cause", async (t) => {
  const { hook } = await target(t, { ".husky/commit-msg": subjectRule });
  await assert.rejects(
    hook(["echo no registry >&2; exit 3"]).checkMessage("feat: fine"),
    /\.husky\/commit-msg hook could not run: setup failed/u,
  );
});

plain(
  "a target with no tracked commit-msg hook is not checked and opens no checkout",
  async (t) => {
    const { hook } = await target(t, { "README.md": "readme\n" });
    assert.deepEqual(await hook().checkMessage("anything"), {
      outcome: "not-checked",
    });
  },
);

plain(
  "a lookup that git cannot answer fails the run instead of reporting no tracked hook",
  async (t) => {
    const { source } = await target(t, { "README.md": "readme\n" });
    const missing = "0".repeat(40);
    assert.throws(
      () =>
        trackedHookOf({
          sourcePath: source,
          startingCommit: missing,
          git: hostGit,
        }),
      /commit-msg hook lookup failed/u,
    );
    assert.throws(
      () =>
        trackedHookOf({
          sourcePath: join(source, "absent"),
          startingCommit: missing,
          git: hostGit,
        }),
      /commit-msg hook lookup failed/u,
    );
  },
);

plain(
  "the tracked hook in the configured hooks directory is the one that runs when two are tracked",
  async (t) => {
    const files = {
      ".husky/commit-msg": subjectRule,
      ".githooks/commit-msg": subjectRule,
    };
    const lookup = async (hooksPath?: string) => {
      const { source, startingCommit } = await target(t, files, hooksPath);
      return trackedHookOf({
        sourcePath: source,
        startingCommit,
        git: hostGit,
      });
    };
    assert.equal(await lookup(".githooks"), ".githooks/commit-msg");
    assert.equal(await lookup(".husky"), ".husky/commit-msg");
    assert.equal(await lookup(".husky/_"), ".husky/commit-msg");
    assert.equal(await lookup(), ".husky/commit-msg");
  },
);

plain(
  "a hook that never finishes fails the run with the hook and the limit",
  async () => {
    await assert.rejects(
      withHookTimeout(".husky/commit-msg", 20, new Promise(() => undefined)),
      /\.husky\/commit-msg hook could not run: timed out after 0\.02 seconds/u,
    );
    assert.equal(
      await withHookTimeout(".husky/commit-msg", 1000, Promise.resolve("done")),
      "done",
    );
  },
);

plain(
  "a checkout that cannot be removed is reported and does not fail the run",
  async () => {
    const reported: string[] = [];
    const run = createRunStartTreeHook(
      {
        sourcePath: "unused",
        setupCommands: [],
        secrets: () => [],
        createSetupPreparer: privateGitSetup,
        git: hostGit,
      },
      {
        create: () => ({
          checkMessage: async () => ({ outcome: "passed" }),
          close: async () => {
            throw new Error("EACCES: permission denied, rmdir");
          },
        }),
        report: (message) => reported.push(message),
      },
    );
    run.at("abc");
    await run.close();
    assert.match(reported.join("\n"), /EACCES: permission denied/u);
  },
);

// Runs a hook as the sandbox does: `/bin/sh -c <script>`, with a null exit code (a signal killed the process) read as 1,
// as Sandcastle's Seatbelt exec reads it (`proc.exitCode ?? 1`). Returns what the hook's verdict is.
async function verdictOf(
  t: TestContext,
  name: string,
  body: string,
  mode = 0o755,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-hook-script-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hook = join(root, name);
  await writeFile(hook, body);
  await chmod(hook, mode);
  const proc = spawn(
    "/bin/sh",
    [
      "-c",
      hookScript({
        toolchain: "",
        checkout: root,
        hook,
        messageFile: join(root, "message"),
      }),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (chunk) => (stdout += String(chunk)));
  proc.stderr.on("data", (chunk) => (stderr += String(chunk)));
  await new Promise((resolve) => proc.on("close", resolve));
  return () => {
    const { exitCode, output } = hookOutcome(`.githooks/${name}`, {
      exitCode: proc.exitCode ?? 1,
      stdout,
      stderr,
    });
    return hookVerdict(`.githooks/${name}`, exitCode, output);
  };
}

plain("a hook that exits 1 is a rejection with its output", async (t) => {
  const verdict = await verdictOf(
    t,
    "commit-msg",
    '#!/bin/sh\necho "bad subject"\nexit 1\n',
  );
  assert.deepEqual(verdict(), { outcome: "rejected", output: "bad subject" });
});

plain(
  "a hook a signal kills fails with the hook, not a rejection",
  async (t) => {
    const verdict = await verdictOf(t, "commit-msg", "#!/bin/sh\nkill -9 $$\n");
    assert.throws(
      verdict,
      /\.githooks\/commit-msg hook could not run: killed/u,
    );
  },
);

plain(
  "a script whose shell a signal kills fails with the hook, not a rejection",
  async (t) => {
    const verdict = await verdictOf(
      t,
      "commit-msg",
      "#!/bin/sh\nkill -9 $PPID\nsleep 5\n",
    );
    assert.throws(
      verdict,
      /\.githooks\/commit-msg hook could not run: did not finish/u,
    );
  },
);

plain(
  "a hook whose interpreter is missing fails with the hook, not a rejection",
  async (t) => {
    const verdict = await verdictOf(
      t,
      "commit-msg",
      "#!/nonexistent/interpreter\n",
    );
    assert.throws(
      verdict,
      // bash reports a missing interpreter as 126, dash as 127.
      /\.githooks\/commit-msg hook could not run: exit 12[67]/u,
    );
  },
);

plain(
  "a husky 8 hook that sources the untracked _/husky.sh fails with the hook, not a rejection",
  async (t) => {
    const verdict = await verdictOf(
      t,
      "commit-msg",
      '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\nexit 0\n',
    );
    assert.throws(
      verdict,
      /\.githooks\/commit-msg hook could not run: exit 126.*_\/husky\.sh/su,
    );
  },
);

plain(
  "a hook file with a shebang that is not executable is made executable and runs",
  async (t) => {
    const verdict = await verdictOf(
      t,
      "commit-msg",
      "#!/bin/sh\nexit 0\n",
      0o644,
    );
    assert.deepEqual(verdict(), { outcome: "passed" });
  },
);
