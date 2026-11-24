import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { gitChildEnv } from "./git-env.mjs";
import { createServer } from "node:http";
import fs, {
  mkdtemp,
  writeFile,
  rm,
  chmod,
  mkdir,
  symlink,
  readFile,
  realpath,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGhTracker,
  createImplementationWriters,
  createGhRunner,
} from "./gh.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { sandboxExecAvailable } from "./test-capabilities.mjs";
import { writerAccess } from "./writer-access.mjs";
import { createGitPublisher } from "./publication.mjs";
import { resolveReviewComparison } from "./review-comparison.mjs";
import { createExploreGithub } from "./explore.mjs";
import { loadExploreReferences } from "./explore-context.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

for (const code of ["ENOENT", "EACCES"])
  test(`sandbox read-root discovery handles listed-entry ${code} safely`, (t) =>
    fixture(async ({ args, root, state }) => {
      const bin = join(root, "tools");
      await mkdir(bin);
      const listed = join(bin, "vanishing");
      await writeFile(listed, "fixture");
      const original = fs.lstat;
      let observed = false;
      const mock = t.mock.method(fs, "lstat", async (path, ...options) => {
        if (path === listed) {
          observed = true;
          if (code === "ENOENT") await rm(listed);
          else
            throw Object.assign(new Error("unexpected filesystem failure"), {
              code,
            });
        }
        return original(path, ...options);
      });
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:/usr/bin`;
      let calls = 0;
      try {
        const session = writerAccess(args, {
          stateDirectory: state,
          gh: async () => {
            calls++;
            return "fixture";
          },
        });
        if (code === "ENOENT") await (await session).gh(["api", "user"]);
        else await assert.rejects(session, { code: "EACCES" });
        assert.equal(observed, true);
        assert.equal(calls, code === "ENOENT" ? 1 : 0);
      } finally {
        process.env.PATH = previous;
        mock.mock.restore();
      }
    }));

// Distinctive diagnostic canaries must not collide with macOS's ordinary /private stack paths.
test("unattended diagnostics retain safe operation, exit status and stop reason without secrets", () =>
  fixture(async ({ args, state, root }) => {
    const script = join(root, "failed-gh");
    await writeFile(
      script,
      `#!${process.execPath}\nconsole.error('Authorization: Bearer synthetic-writer-canary /Users/diagnostic-canary/operator');\nconsole.log('diagnostic-canary stdout');\nprocess.exit(7);\n`,
      { mode: 0o700 }
    );
    const runner = createGhRunner({ command: script });
    let calls = 0;
    const session = await writerAccess(args, {
      stateDirectory: state,
      gh: (...input) => {
        calls++;
        return runner(...input);
      },
    });
    await assert.rejects(
      session.gh(["issue", "view", "diagnostic-canary-argument"]),
      (error) => {
        assert.match(
          error.message,
          /gh issue view; category=process-exit; exit=7/
        );
        assert.equal(session.access.signal.reason, error);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(
          error.stack + JSON.stringify(error),
          /synthetic|Authorization|diagnostic-canary|Bearer/
        );
        return true;
      }
    );
    await assert.rejects(
      session.gh(["api", "user"]),
      /stopped after GitHub access failure/
    );
    assert.throws(
      () => session.access.assertActive(),
      /stopped after GitHub access failure/
    );
    assert.equal(calls, 1);
  }));

for (const [label, expected] of [
  ["explore reference read", "explore reference read"],
  ["explore issue read", "explore issue read"],
  ["relomy/secret-repo issues/9", "api request"],
  ["api user", "api request"],
  [undefined, "api request"],
])
  test(`unattended failure of an api call labelled ${JSON.stringify(label)} reports ${expected} and never the endpoint`, () =>
    fixture(async ({ args, state }) => {
      const seen = [];
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async (_argv, options) => {
          seen.push(options);
          throw Object.assign(new Error("Not Found"), { exitCode: 1 });
        },
      });
      await assert.rejects(
        session.gh(["api", "repos/relomy/secret-repo/issues/9"], {
          operation: label,
        }),
        (error) => {
          assert.equal(
            error.message,
            `Unattended GitHub access failed (gh ${expected}; category=process-exit; exit=1); no further GitHub calls permitted`
          );
          assert.doesNotMatch(error.message, /secret-repo|issues\/9/);
          return true;
        }
      );
      // The label is a host-side diagnostic and never reaches the gh runner.
      assert.equal(seen[0].operation, undefined);
    }));

for (const [failure, category] of [
  [{ code: "ENOENT" }, "unavailable"],
  [{ code: "ETIMEDOUT" }, "timeout"],
  [{ code: "ABORT_ERR" }, "aborted"],
  [{ code: "secret-code", status: "secret-status" }, "command-failure"],
  [{ code: "toString", exitCode: "secret-exit" }, "command-failure"],
  [null, "missing-login"],
])
  test(`unattended ${category} diagnostics stop all later access`, () =>
    fixture(async ({ args, state }) => {
      let calls = 0;
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          calls++;
          if (failure)
            throw Object.assign(new Error("secret-cause"), failure, {
              stderr: "secret-stderr",
              stdout: "secret-stdout",
            });
          return " ";
        },
      });
      await assert.rejects(session.gh(["api", "user"]), (error) => {
        assert.match(
          error.message,
          new RegExp(`gh api user; category=${category}; exit=unknown`)
        );
        assert.equal(session.access.signal.reason, error);
        assert.doesNotMatch(error.stack + JSON.stringify(error), /secret/);
        return true;
      });
      await assert.rejects(session.gh(["pr", "create"]), /stopped/);
      assert.equal(calls, 1);
    }));

// The wording `gh` itself prints, carried by the error the runner throws.
for (const [name, stderr, wording] of [
  [
    "a missing resource",
    "gh: Not Found (HTTP 404)",
    /stopped after HTTP status 404$/,
  ],
  [
    "a rejected token",
    "gh: Bad credentials (HTTP 401)",
    /stopped after HTTP status 401$/,
  ],
])
  test(`unattended stop names ${name} as the later-call reason`, () =>
    fixture(async ({ args, state }) => {
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          const status = /HTTP(?: error)? (\d{3})/u.exec(stderr)?.[1];
          throw Object.assign(new Error(`gh api failed (exit 1): ${stderr}`), {
            exitCode: 1,
            ...(status ? { status: Number(status) } : {}),
          });
        },
      });
      await assert.rejects(session.gh(["api", "user"]));
      await assert.rejects(session.gh(["api", "user"]), wording);
    }));

for (const [label, status] of [
  ["release", 404],
  ["agent:in-progress", 403],
])
  test(`activity label ${label} HTTP ${status} still stops unattended access`, () =>
    fixture(async ({ args, state }) => {
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          throw Object.assign(
            new Error(`gh api failed (exit 1): HTTP ${status}`),
            { exitCode: 1, status }
          );
        },
      });
      const tracker = createGhTracker({ repo: "o/r", gh: session.gh });
      await assert.rejects(
        tracker.addIssueLabel({ repo: "o/r", issue: 7, label }),
        new RegExp(`HTTP status ${status}`)
      );
      await assert.rejects(session.gh(["api", "user"]), /stopped/u);
      assert.equal(session.access.signal.aborted, true);
    }));

test("real gh 404s on activity label existence reads leave unattended access open", () =>
  fixture(async ({ args, state, root }) => {
    const script = join(root, "gh-404");
    await writeFile(
      script,
      `#!${process.execPath}\nconst args = process.argv.slice(2).join(' ');\nif (args.includes('/labels/agent%3A')) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }\nconsole.log('{}');\n`
    );
    await chmod(script, 0o700);
    const runner = createGhRunner({ command: script });
    const session = await writerAccess(args, {
      stateDirectory: state,
      gh: runner,
    });
    const tracker = createGhTracker({
      repo: "example/fixture",
      gh: session.gh,
    });
    for (const label of ["agent:in-progress", "agent:needs-attention"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep each label request ordered through one unattended session.
      await assert.rejects(
        tracker.addIssueLabel({ repo: "example/fixture", issue: 1, label }),
        (error) => {
          assert.match(error.message, new RegExp(label));
          assert.match(error.message, /gh label create/);
          return true;
        }
      );
    }
    assert.equal(session.access.signal.aborted, false);
    await session.gh(["api", "repos/example/fixture/issues/1/comments"]);
  }));

for (const status of [403, 500])
  test(`activity label existence HTTP ${status} still stops unattended access`, () =>
    fixture(async ({ args, state }) => {
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), {
            status,
            exitCode: 1,
          });
        },
      });
      const tracker = createGhTracker({ repo: "o/r", gh: session.gh });
      await assert.rejects(
        tracker.addIssueLabel({
          repo: "o/r",
          issue: 7,
          label: "agent:in-progress",
        }),
        new RegExp(`HTTP status ${status}`)
      );
      assert.equal(session.access.signal.aborted, true);
      await assert.rejects(session.gh(["api", "later call"]), /stopped/u);
    }));

for (const operation of ["add", "remove"])
  test(`activity label ${operation} HTTP 404 leaves unattended access open`, () =>
    fixture(async ({ args, state }) => {
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async (argv) => {
          const command = argv.join(" ");
          if (
            command.includes("/labels/agent%3A") &&
            !command.includes("issues/1/labels")
          )
            return "{}";
          if (
            command.includes("--method POST") ||
            command.includes("--method DELETE")
          )
            throw Object.assign(new Error("HTTP 404"), {
              status: 404,
              exitCode: 1,
            });
          return "{}";
        },
      });
      const tracker = createGhTracker({
        repo: "example/fixture",
        gh: session.gh,
      });
      const request =
        operation === "add"
          ? tracker.addIssueLabel({
              repo: "example/fixture",
              issue: 1,
              label: "agent:in-progress",
            })
          : tracker.removeIssueLabel({
              repo: "example/fixture",
              issue: 1,
              label: "agent:in-progress",
            });
      await assert.rejects(
        request,
        operation === "add"
          ? /could not be added/
          : /may not be on the issue or may not exist/
      );
      assert.equal(session.access.signal.aborted, false);
      await session.gh(["api", "later call"]);
    }));

test("activity label HTTP 401 still stops unattended access", () =>
  fixture(async ({ args, state }) => {
    const session = await writerAccess(args, {
      stateDirectory: state,
      gh: async () => {
        throw Object.assign(new Error("gh: Bad credentials (HTTP 401)"), {
          status: 401,
          exitCode: 1,
        });
      },
    });
    const tracker = createGhTracker({
      repo: "example/fixture",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.addIssueLabel({
        repo: "example/fixture",
        issue: 1,
        label: "agent:in-progress",
      }),
      /HTTP status 401/
    );
    assert.equal(session.access.signal.aborted, true);
  }));

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

for (const [operation, termination, category, exit] of [
  ["ls-remote", "process.exit(7)", "process-exit", 7],
  ["push", "process.exit(7)", "process-exit", 7],
  [
    "push",
    "process.kill(process.pid, 'SIGTERM')",
    "command-failure",
    "unknown",
  ],
])
  test(`unattended git ${operation} ${category} retains safe failure metadata and stops later access`, () =>
    fixture(async ({ args, root, repo, state }) => {
      let calls = 0;
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          calls++;
          return "fixture";
        },
      });
      const commit = git(repo, "rev-parse", "HEAD");
      const bin = join(root, "bin");
      const marker = join(root, "transport-count");
      await mkdir(bin);
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n');
  console.error('Authorization: Bearer synthetic-writer-canary https://user:password@github.com/diagnostic-canary /Users/diagnostic-canary/operator');
  console.log(process.env.GIT_CONFIG_VALUE_2 + ' diagnostic-canary stdout');
  ${termination};
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const publisher = createGitPublisher({
          repositoryPath: repo,
          access: session.access,
        });
        const invoke = () =>
          operation === "push"
            ? publisher.publishBranch({
                branch: "factory/diagnostic-canary-branch",
                commit,
                startingCommit: commit,
              })
            : publisher.remoteBranchSha({
                branch: "factory/diagnostic-canary-branch",
              });
        await assert.rejects(invoke(), (error) => {
          assert.equal(
            error.message,
            `Unattended GitHub access failed (git ${operation}; category=${category}; exit=${exit}${operation === "push" ? "; pre-push=absent; hook-exit=unknown; hook-signal=unknown" : ""}); no further GitHub calls permitted`
          );
          assert.equal(session.access.signal.reason, error);
          assert.equal(error.cause, undefined);
          assert.deepEqual(Object.keys(error), []);
          assert.doesNotMatch(
            error.stack + JSON.stringify(error),
            /synthetic|Authorization|Bearer|password|diagnostic-canary|Basic/
          );
          return true;
        });
        await assert.rejects(session.gh(["api", "user"]), /stopped/);
        await assert.rejects(invoke(), /stopped/);
        assert.equal(calls, 0);
        assert.equal(await readFile(marker, "utf8"), "called\n");
      } finally {
        process.env.PATH = previous;
      }
    }));

for (const transport of ["push", "fetch", "missing-commit fetch"])
  test(`unattended ${transport} never opens a submodule transport despite recursive configuration`, () =>
    fixture(async ({ args, root, repo, state }) => {
      const subSource = createScratchRepo(join(root, "sub-source"));
      git(subSource, "config", "user.email", "test@example.invalid");
      git(subSource, "config", "user.name", "Test");
      git(subSource, "commit", "--allow-empty", "-qm", "seed");
      git(
        repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "sub"
      );
      git(repo, "commit", "-qam", "add submodule");
      const remote = join(root, "parent.git");
      git(root, "clone", "-q", "--bare", repo, remote);
      const sub = join(repo, "sub");
      git(sub, "config", "user.email", "test@example.invalid");
      git(sub, "config", "user.name", "Test");
      git(sub, "commit", "--allow-empty", "-qm", "unpushed submodule commit");
      git(
        sub,
        "remote",
        "set-url",
        "origin",
        "ssh://git@example.invalid/sub.git"
      );
      git(repo, "commit", "-qam", "advance submodule");
      const head = git(repo, "rev-parse", "HEAD");
      if (transport !== "push")
        git(repo, "push", "--recurse-submodules=no", remote, "HEAD:main");
      let missingHead;
      const taskFile = join(root, "task.json");
      if (transport === "missing-commit fetch") {
        const author = join(root, "author");
        git(root, "clone", "-q", remote, author);
        git(author, "config", "user.email", "test@example.invalid");
        git(author, "config", "user.name", "Test");
        git(author, "commit", "--allow-empty", "-qm", "remote-only commit");
        missingHead = git(author, "rev-parse", "HEAD");
        git(author, "push", "-q", "origin", "HEAD:main");
        await writeFile(
          taskFile,
          JSON.stringify({
            id: "recursion-test",
            request: "Fixture",
            input: { head: missingHead },
          })
        );
      }
      git(repo, "config", "push.recurseSubmodules", "only");
      git(repo, "config", "fetch.recurseSubmodules", "true");
      git(repo, "config", "submodule.recurse", "true");
      git(repo, "config", "submodule.sub.fetchRecurseSubmodules", "true");
      const session = await writerAccess(args, {
        gh: async () => "fixture",
        stateDirectory: state,
      });
      const marker = join(root, "ssh-used");
      const ssh = join(root, "ssh-sentinel");
      await writeFile(
        ssh,
        `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'SSH invoked\\n');\nprocess.exit(42);\n`,
        { mode: 0o700 }
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      // Only the approved parent destination is translated to a disposable local
      // remote. Real Git handles recursion; any submodule SSH call hits the sentinel.
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'fetch'].includes(args[0])) {
  for (let i = 1; i < args.length; i++)
    if (['origin', 'https://github.com/example/fixture.git'].includes(args[i])) args[i] = ${JSON.stringify(remote)};
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = {
        PATH: process.env.PATH,
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND,
        GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT,
      };
      process.env.PATH = `${bin}:${previous.PATH}`;
      process.env.GIT_SSH_COMMAND = ssh;
      process.env.GIT_SSH_VARIANT = "ssh";
      let failure;
      try {
        if (transport === "push")
          await createGitPublisher({
            repositoryPath: repo,
            access: session.access,
          }).publishBranch({
            branch: "factory/test",
            commit: head,
            startingCommit: head,
          });
        else if (transport === "fetch")
          assert.equal(
            resolveReviewComparison({
              repositoryPath: repo,
              head,
              baseBranch: "main",
              access: session.access,
            }).targetTip,
            head
          );
        else {
          const taskArgs = [...args];
          taskArgs.splice(taskArgs.indexOf("--issue"), 2, "--task", taskFile);
          await assert.rejects(
            main(taskArgs, {
              gh: async () => "fixture",
              createPhaseRunner: () => {
                throw new Error("fetch completed before runner");
              },
            }),
            /fetch completed before runner/
          );
          assert.equal(git(repo, "rev-parse", "FETCH_HEAD"), missingHead);
        }
      } catch (error) {
        failure = error;
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      if (failure) throw failure;
      if (transport === "push")
        assert.equal(git(remote, "rev-parse", "refs/heads/factory/test"), head);
    }));

for (const status of [401, 302])
  test(`real HTTP ${status} never invokes an inherited helper or retries`, () =>
    fixture(async ({ args, root, repo, state }) => {
      const requests = [];
      const server = createServer((request, response) => {
        requests.push(request.headers.authorization);
        response.writeHead(
          status,
          status === 401
            ? { "WWW-Authenticate": 'Basic realm="fixture"' }
            : { Location: `${local}redirected` }
        );
        response.end();
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const local = `http://127.0.0.1:${server.address().port}/`;
      const helper = join(root, "helper");
      const marker = join(root, "helper-used");
      await writeFile(
        helper,
        `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called');\nprocess.stdout.write('username=ambient\\npassword=synthetic-ambient\\n');\n`,
        { mode: 0o700 }
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      // Translate only the approved destination and its header scope to loopback. Git's
      // HTTP transport, config precedence, helper invocation and 401 handling remain real.
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  for (let i = 0; i < args.length; i++) if (args[i] === 'origin') args[i] = 'https://github.com/example/fixture.git';
  for (let i = 0; i < args.length; i++) args[i] = args[i].replace('https://github.com/', ${JSON.stringify(local)});
  process.env.GIT_CONFIG_KEY_2 = 'http.' + ${JSON.stringify(local)} + '.extraHeader';
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = {
        PATH: process.env.PATH,
        GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
      };
      try {
        const session = await writerAccess(args, {
          gh: async () => "fixture",
          stateDirectory: state,
        });
        process.env.PATH = `${bin}:${previous.PATH}`;
        process.env.GIT_CONFIG_PARAMETERS = `'credential.helper=${helper}'`;
        const publisher = createGitPublisher({
          repositoryPath: repo,
          access: session.access,
        });
        await assert.rejects(
          publisher.remoteBranchSha({ branch: "factory/test" }),
          /GitHub access failed/
        );
        assert.deepEqual(requests, [
          "Basic " +
            Buffer.from("x-access-token:synthetic-writer-canary").toString(
              "base64"
            ),
        ]);
        await assert.rejects(readFile(marker), { code: "ENOENT" });
        await assert.rejects(session.gh(["api", "user"]), /stopped/);
        await assert.rejects(
          publisher.remoteBranchSha({ branch: "factory/test" }),
          /stopped/
        );
        assert.equal(requests.length, 1);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await new Promise((resolve) => server.close(resolve));
      }
    }));
test("an unattended Explore reference to another repository issues no gh call and leaves access active (#232)", () =>
  fixture(async ({ args, state }) => {
    const calls = [];
    const session = await writerAccess(args, {
      stateDirectory: state,
      gh: async (argv) => {
        calls.push(argv[1]);
        if (argv[1] === "user") return "fixture-writer";
        // The unattended token is scoped to this repository only.
        if (!argv[1].toLowerCase().startsWith("repos/example/fixture/"))
          throw Object.assign(new Error("Not Found"), { exitCode: 1 });
        return argv.includes("--paginate")
          ? JSON.stringify([[]])
          : JSON.stringify({ number: 7, title: "Own", body: "x", comments: 0 });
      },
    });
    const github = await createExploreGithub({
      repo: "example/fixture",
      env: session.env,
      gh: session.gh,
      strictIdentity: true,
    });
    const context = { references: [], additionalOmissions: 0 };
    await loadExploreReferences({
      repo: "example/fixture",
      head: "abc",
      issue: { number: 1, body: "See relomy/other#217 and Example/Fixture#7." },
      comments: [],
      github,
      bounded: (read) => read(),
      context,
    });
    assert.deepEqual(
      context.references.map((reference) => reference.status),
      ["out-of-scope", "read"]
    );
    assert.ok(calls.every((endpoint) => !endpoint.includes("relomy/other")));
    // A cross-repository reference must not trip the credential-rejection stop.
    session.access.assertActive();
    assert.equal(await session.gh(["api", "user"]), "fixture-writer");
  }));

// `root` is canonical: macOS tmpdir() is a symlink, and sandboxReadRoots lstat's
// entries under realpaths, so path-exact fs.lstat mocks must see the same form.
// The token lives under `tokenParent`, which decides which read root holds it.
async function fixture(body, parent = tmpdir(), tokenParent = homedir()) {
  const root = await realpath(
    await mkdtemp(join(parent, ".factory-writer-test-"))
  );
  const writerRoot = await mkdtemp(
    join(tokenParent, ".factory-writer-token-test-")
  );
  try {
    const repo = createScratchRepo(join(root, "source"));
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "Test");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture.git"
    );
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ checks: ["true"] })
    );
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "seed");
    const file = join(writerRoot, "writer");
    await writeFile(file, "synthetic-writer-canary\n", { mode: 0o600 });
    const state = join(root, "state");
    const args = [
      "run",
      "--repo",
      repo,
      "--issue",
      "1",
      "--state-dir",
      state,
      "--unattended",
      "--writer-token-file",
      file,
    ];
    await body({ root, repo, file, state, args });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(writerRoot, { recursive: true, force: true });
  }
}

// A target repository's tracked `.husky/pre-push` body: scrub git's exported env, then test. A fixture (#437).
const HUSKY_FIXTURE_HOOK = `unset $(git rev-parse --local-env-vars)
for name in $(env | sed -n -e 's/^\\(GIT_CONFIG_KEY_[0-9][0-9]*\\)=.*/\\1/p' -e 's/^\\(GIT_CONFIG_VALUE_[0-9][0-9]*\\)=.*/\\1/p'); do unset "$name"; done
npm test
`;

// `.husky/_` is generated by `npm run setup` and is untracked; CI installs with
// --ignore-scripts. Run husky's own generator in a scratch repository so the
// real dispatcher files exist without depending on checkout state.
async function huskyDispatcher(root, name) {
  const scratch = join(root, "husky-scratch");
  await mkdir(scratch, { recursive: true });
  createScratchRepo(scratch);
  const env = { ...process.env };
  delete env.HUSKY;
  const generated = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import husky from ${JSON.stringify(import.meta.resolve("husky"))}; const failure = husky(".husky"); if (failure) { console.error(failure); process.exit(1); }`,
    ],
    { cwd: scratch, env: gitChildEnv(env), encoding: "utf8" }
  );
  assert.equal(generated.status, 0, generated.stderr);
  return readFile(join(scratch, ".husky", "_", name));
}

for (const count of [undefined, "0"])
  test(`husky removes orphan indexed config with count ${count ?? "absent"}`, () =>
    fixture(async ({ root, repo }) => {
      const hooks = join(repo, ".hooks");
      const bin = join(repo, "node_modules", ".bin");
      await mkdir(hooks);
      await mkdir(bin, { recursive: true });
      for (const name of ["pre-push", "h"])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await writeFile(join(hooks, name), await huskyDispatcher(root, name), {
          mode: 0o700,
        });
      await writeFile(join(repo, "pre-push"), HUSKY_FIXTURE_HOOK);
      await writeFile(
        join(bin, "npm"),
        `#!${process.execPath}
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['test']);
assert.equal(Object.keys(process.env).some(name => /^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(name)), false);
assert.equal(process.env.GIT_CONFIG_COUNT, undefined);
assert.equal(process.env.GIT_CONFIG_KEY_1suffix, 'preserved');
`,
        { mode: 0o700 }
      );
      const env = gitChildEnv();
      for (const name of Object.keys(env))
        if (
          /^GIT_CONFIG_(COUNT|PARAMETERS|KEY_[0-9]+|VALUE_[0-9]+)$/.test(name)
        )
          delete env[name];
      Object.assign(env, {
        HOME: root,
        XDG_CONFIG_HOME: root,
        GIT_CONFIG_KEY_00042: "fixture.harmless",
        GIT_CONFIG_VALUE_987654: "harmless-orphan-sentinel",
        GIT_CONFIG_KEY_1suffix: "preserved",
      });
      if (count !== undefined) env.GIT_CONFIG_COUNT = count;
      const before = { ...env };
      const result = spawnSync(join(hooks, "pre-push"), [], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, "orphan config reached hook descendants");
      assert.deepEqual(env, before);
    }));

for (const scenario of [
  "success",
  "hook-failure",
  "hook-signal",
  "incomplete",
  "before-hook",
  "after-hook",
  "absent",
  "non-executable",
  "invalid-metadata",
  "oversized-metadata",
  "remote-rejection",
  "http-failure",
  "credential-failure",
  "up-to-date",
  "husky",
])
  test(`independent unattended push distinguishes ${scenario} without raw diagnostics`, () =>
    fixture(async ({ args, root, repo, state }) => {
      const hooks = join(repo, ".hooks");
      const reached = join(root, "hook-reached");
      const remote = join(root, "remote.git");
      await mkdir(hooks);
      await writeFile(join(hooks, "fixture-note"), "tracked directory\n");
      await writeFile(
        join(hooks, "pre-push"),
        `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.equal(process.argv[1], require('node:path').join(process.cwd(), '.hooks/pre-push'));
assert.equal(process.argv[2], ${JSON.stringify(remote)});
assert.equal(process.argv[3], ${JSON.stringify(remote)});
const input = fs.readFileSync(0, 'utf8');
${scenario === "up-to-date" ? "assert.equal(input, '');" : "assert.ok(input.includes('refs/heads/factory/diagnostic'));"}
// The original hook receives no writable telemetry descriptor.
assert.throws(() => fs.writeSync(3, 'entered\\nexit=0\\n'));
fs.writeFileSync(${JSON.stringify(reached)}, 'reached');
// Deliberately imitate telemetry on ordinary output; the observation comes only from the private pipe, never from this output.
console.log('entered\\nexit=99\\nAuthorization: synthetic-writer-canary /Users/diagnostic-canary/operator');
console.error(process.env.GIT_CONFIG_VALUE_2 + ' diagnostic-canary stderr');
${scenario === "hook-failure" ? "console.error('excess-marker' + 'x'.repeat(12000)); console.error('Authorization: Bearer synthetic-writer-canary');" : ""}
${scenario === "incomplete" ? "process.kill(process.ppid, 'SIGKILL');" : ""}
${scenario === "hook-signal" ? "process.kill(process.pid, 'SIGTERM');" : ""}
process.exit(${scenario === "hook-failure" ? 7 : 0});
`,
        { mode: scenario === "non-executable" ? 0o600 : 0o700 }
      );
      if (scenario === "husky") {
        // The real dispatcher resolves its tracked body above the original
        // hook directory. Invoking a copied dispatcher would resolve it wrong.
        for (const name of ["pre-push", "h"])
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await writeFile(
            join(hooks, name),
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            await huskyDispatcher(root, name),
            { mode: 0o700 }
          );
        await writeFile(join(repo, "pre-push"), HUSKY_FIXTURE_HOOK);
      }
      if (scenario === "absent") await rm(join(hooks, "pre-push"));
      git(repo, "config", "core.hooksPath", ".hooks");
      git(repo, "add", ".");
      git(repo, "commit", "--allow-empty", "-qm", "fixture hook");
      const commit = git(repo, "rev-parse", "HEAD");
      createScratchRepo(remote, { bare: true });
      const home = join(root, "run");
      git(root, "clone", "-q", "--no-hardlinks", repo, home);
      git(home, "remote", "remove", "origin");
      git(home, "config", "core.hooksPath", ".hooks");
      if (scenario === "remote-rejection")
        await writeFile(
          join(remote, "hooks", "pre-receive"),
          `#!/bin/sh\nexit 1\n`,
          { mode: 0o700 }
        );
      if (scenario === "up-to-date") {
        git(remote, "fetch", "-q", home, commit);
        git(remote, "update-ref", "refs/heads/factory/diagnostic", commit);
      }
      let ghCalls = 0;
      const session = await writerAccess(args, {
        stateDirectory: state,
        gh: async () => {
          ghCalls++;
          return "fixture";
        },
      });
      const bin = join(root, "bin");
      const attempts = join(root, "attempts");
      await mkdir(bin);
      if (scenario === "husky")
        await writeFile(
          join(bin, "npm"),
          `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['test']);
assert.equal(process.env.GIT_CONFIG_COUNT, undefined);
assert.equal(Object.keys(process.env).some(name => /^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(name)), false);
assert.throws(() => fs.writeSync(3, 'entered\\nexit=99\\n'));
const nested = require('node:child_process').spawnSync('/usr/bin/git', ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/example/fixture.git'], {encoding:'utf8'});
assert.equal(nested.status, 1);
assert.ok(fs.readFileSync(0,'utf8').includes('refs/heads/factory/diagnostic'));
fs.writeFileSync(${JSON.stringify(reached)}, 'reached');
`,
          { mode: 0o700 }
        );
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'push') process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
fs.appendFileSync(${JSON.stringify(attempts)}, 'attempt\\n');
const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-writer-canary').toString('base64');
function credential() {
  const selected = spawnSync('/usr/bin/git', ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/example/fixture.git'], {encoding:'utf8'});
  if (selected.status !== 0 || selected.stdout.trim() !== expected) process.exit(91);
}
credential();
if (${JSON.stringify(scenario)} === 'husky') {
  process.env.GIT_CONFIG_KEY_123 = 'fixture.harmless';
  process.env.GIT_CONFIG_VALUE_987654 = 'orphan-sentinel';
  process.env.GIT_CONFIG_KEY_00042 = 'fixture.harmless';
}
const parentConfig = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_/.test(name)));
console.error('Authorization: synthetic-writer-canary /Users/diagnostic-canary/operator');
if (${JSON.stringify(scenario)} === 'before-hook') process.exit(1);
// Wording Git itself prints for these failures; the push never reaches the hook.
if (${JSON.stringify(scenario)} === 'http-failure') { console.error("fatal: unable to access 'https://github.com/example/fixture.git/': The requested URL returned error: 403"); process.exit(128); }
if (${JSON.stringify(scenario)} === 'credential-failure') { console.error("remote: Invalid username or password.\\nfatal: Authentication failed for 'https://github.com/example/fixture.git/'"); process.exit(128); }
if (${JSON.stringify(scenario)} === 'invalid-metadata') { fs.writeSync(3, 'Authorization: synthetic-writer-canary /Users/diagnostic-canary/operator'); process.exit(1); }
if (${JSON.stringify(scenario)} === 'oversized-metadata') { fs.writeSync(3, 'x'.repeat(1024)); process.exit(1); }
if (args[args.length - 2] !== 'https://github.com/example/fixture.git') process.exit(92);
args[args.length - 2] = ${JSON.stringify(remote)};
const result = spawnSync('/usr/bin/git', args, {stdio:process.env.GIT_CONFIG_KEY_4 === 'core.hooksPath' ? [0,1,2,3] : 'inherit'});
credential();
require('node:assert/strict').deepEqual(Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_/.test(name))), parentConfig);
process.exit(${JSON.stringify(scenario)} === 'after-hook' ? 1 : (result.status ?? 1));
`,
        { mode: 0o700 }
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      const runRepository = { repositoryPath: home, sourcePath: repo };
      const publisher = createGitPublisher({
        repositoryPath: repo,
        access: session.access,
        diagnosticsDirectory: join(state, "diagnostics", "push-test"),
      });
      const invoke = () =>
        publisher.publishBranch({
          branch: "factory/diagnostic",
          commit,
          startingCommit: commit,
          runRepository,
          expectedRemoteSha:
            scenario === "up-to-date" ? commit : "0".repeat(40),
        });
      const success = [
        "success",
        "absent",
        "non-executable",
        "up-to-date",
        "husky",
      ].includes(scenario);
      const observation = {
        success: "completed; hook-exit=0; hook-signal=none",
        "hook-failure": "completed; hook-exit=7; hook-signal=none",
        "hook-signal": "completed; hook-exit=unknown; hook-signal=terminated",
        incomplete: "entered; hook-exit=unknown; hook-signal=unknown",
        "before-hook": "not-entered; hook-exit=unknown; hook-signal=unknown",
        "http-failure": "not-entered; hook-exit=unknown; hook-signal=unknown",
        "credential-failure":
          "not-entered; hook-exit=unknown; hook-signal=unknown",
        "after-hook": "completed; hook-exit=0; hook-signal=none",
        absent: "absent; hook-exit=unknown; hook-signal=unknown",
        "non-executable": "absent; hook-exit=unknown; hook-signal=unknown",
        "invalid-metadata": "unknown; hook-exit=unknown; hook-signal=unknown",
        "oversized-metadata": "unknown; hook-exit=unknown; hook-signal=unknown",
        "remote-rejection": "completed; hook-exit=0; hook-signal=none",
        "up-to-date": "completed; hook-exit=0; hook-signal=none",
        husky: "completed; hook-exit=0; hook-signal=none",
      }[scenario];
      try {
        if (success) assert.equal((await invoke()).prePush, observation);
        else {
          const hookRejected = ["hook-failure", "hook-signal"].includes(
            scenario
          );
          const tailFile = join(
            state,
            "diagnostics",
            "push-test",
            "push-hook-output-tail.log"
          );
          let outputPath;
          await assert.rejects(invoke(), (error) => {
            assert.match(error.message, new RegExp(`pre-push=${observation}`));
            if (hookRejected) {
              outputPath = /hook-output=([^) ;\s]+)/u.exec(error.message)?.[1];
              assert.ok(
                outputPath,
                "failure includes the retained output path"
              );
            } else assert.doesNotMatch(error.message, /hook-output=/u);
            assert.equal(error.cause, undefined);
            assert.equal(session.access.signal.reason, error);
            assert.doesNotMatch(
              error.stack + JSON.stringify(error),
              /synthetic|Authorization|Basic|diagnostic-canary|stderr|stdout/
            );
            return true;
          });
          if (hookRejected) {
            const output = await readFile(outputPath, "utf8");
            assert.ok(Buffer.byteLength(output) <= 8192);
            assert.doesNotMatch(
              output,
              /excess-marker|synthetic-writer-canary/
            );
            assert.match(output, /\[REDACTED\]/u);
            if (scenario === "hook-failure")
              assert.match(output, /excess-marker|x{100}/u);
          } else
            // The retained tail is hook output; a push that failed without a hook failure leaves none.
            await assert.rejects(readFile(tailFile), { code: "ENOENT" });
          await assert.rejects(
            session.gh(["api", "user"]),
            {
              "hook-failure": /stopped after hook failure/,
              "hook-signal": /stopped after hook failure/,
              "http-failure": /stopped after HTTP status 403: git push/,
              "credential-failure": /stopped after credential rejection/,
            }[scenario] ?? /stopped after GitHub access failure/
          );
          await assert.rejects(invoke(), /stopped/);
          assert.equal(ghCalls, 0);
        }
        assert.equal(await readFile(attempts, "utf8"), "attempt\n");
        const invoked = ![
          "before-hook",
          "http-failure",
          "credential-failure",
          "absent",
          "non-executable",
          "invalid-metadata",
          "oversized-metadata",
        ].includes(scenario);
        if (invoked) assert.equal(await readFile(reached, "utf8"), "reached");
        else await assert.rejects(readFile(reached), { code: "ENOENT" });
        if (success || scenario === "after-hook")
          assert.equal(
            git(remote, "rev-parse", "refs/heads/factory/diagnostic"),
            commit
          );
        else
          assert.equal(
            git(
              remote,
              "for-each-ref",
              "--format=%(objectname)",
              "refs/heads/factory/diagnostic"
            ),
            ""
          );
      } finally {
        process.env.PATH = previous;
      }
    }));

test("legacy unattended publication refuses multiple push destinations before transport", () =>
  fixture(async ({ args, root, repo, state }) => {
    const session = await writerAccess(args, {
      gh: async () => "fixture",
      stateDirectory: state,
    });
    git(
      repo,
      "config",
      "--add",
      "remote.origin.pushurl",
      "https://github.com/example/fixture.git"
    );
    git(
      repo,
      "config",
      "--add",
      "remote.origin.pushurl",
      "ssh://git@example.invalid/fixture.git"
    );
    const head = git(repo, "rev-parse", "HEAD");
    const bin = join(root, "bin");
    const marker = join(root, "network-attempt");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected network');
  process.exit(42);
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
      { mode: 0o700 }
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      const publisher = createGitPublisher({
        repositoryPath: repo,
        access: session.access,
      });
      await assert.rejects(
        publisher.publishBranch({
          branch: "factory/test",
          commit: head,
          startingCommit: head,
        }),
        /GitHub access failed/
      );
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      await assert.rejects(session.gh(["api", "user"]), /stopped/);
    } finally {
      process.env.PATH = previous;
    }
  }));

test("unattended refuses a missing credential before initial issue access", async () => {
  let calls = 0;
  await assert.rejects(
    main(["run", "--issue", "1", "--repo", ".", "--unattended"], {
      fetchIssue: async () => {
        calls++;
      },
      createWriters: async () => {
        calls++;
      },
    }),
    /--writer-token-file/
  );
  assert.equal(calls, 0);
});

test("duplicate sandbox path options refuse before any GitHub access", () =>
  fixture(async ({ args, root }) => {
    for (const flag of ["--repo", "--state-dir", "--codex-home"]) {
      let calls = 0;
      const argv = [...args];
      if (!argv.includes(flag)) argv.push(flag, join(root, "unused"));
      argv.push(flag, root);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        main(argv, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
        }),
        /Duplicate/
      );
      assert.equal(calls, 0);
    }
  }));

test("writer files under sandbox toolchain read roots refuse before GitHub access", () =>
  fixture(async ({ args, root }) => {
    const file = join(root, "toolchain-writer");
    await writeFile(file, "synthetic-writer-canary\n", { mode: 0o600 });
    const localArgs = args.map((arg) =>
      arg === args[args.indexOf("--writer-token-file") + 1] ? file : arg
    );
    const previous = process.env.PATH;
    process.env.PATH = `${root}:${previous}`;
    let calls = 0;
    try {
      await assert.rejects(
        main(localArgs, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
        }),
        /sandbox.*read/i
      );
      assert.equal(calls, 0);
    } finally {
      process.env.PATH = previous;
    }
  }));

test(
  "owner-only writer files in a system read root refuse before GitHub access",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    // Homebrew's prefix is a same-user writable system read root on the acceptance host.
    // Other hosts still exercise dynamically discovered toolchain roots above.
    const { access } = await import("node:fs/promises");
    try {
      await access("/opt/homebrew", 2);
    } catch {
      t.skip("no writable Homebrew system read fixture location");
      return;
    }
    await fixture(
      async ({ args }) => {
        let calls = 0;
        await assert.rejects(
          main(args, {
            gh: async () => {
              calls++;
              throw new Error("unexpected access");
            },
          }),
          /sandbox.*read/i
        );
        assert.equal(calls, 0);
      },
      tmpdir(),
      "/opt/homebrew"
    );
  }
);

test("URL-specific ambient authorization refuses before initial GitHub access", () =>
  fixture(async ({ args, repo }) => {
    git(
      repo,
      "config",
      "http.https://github.com/example/.extraHeader",
      "Authorization: synthetic-ambient"
    );
    let calls = 0;
    await assert.rejects(
      main(args, {
        gh: async () => {
          calls++;
          throw new Error("unexpected access");
        },
      }),
      /URL-specific/
    );
    assert.equal(calls, 0);
  }));

for (const key of [
  "url.ssh://git@example.invalid/.insteadOf",
  "url.ssh://git@example.invalid/.pushInsteadOf",
  "http.cookieFile",
  "http.https://github.com/.cookieFile",
  "http.https://github.com/example/.followRedirects",
])
  test(`unattended refuses inherited ${key} before GitHub and at transport`, () =>
    fixture(async ({ args, repo, state }) => {
      const session = await writerAccess(args, {
        gh: async () => {
          throw new Error("unexpected GitHub call");
        },
        stateDirectory: state,
      });
      git(repo, "config", key, "synthetic-conflict");
      let calls = 0;
      await assert.rejects(
        writerAccess(args, {
          gh: async () => {
            calls++;
          },
          stateDirectory: state,
        }),
        /rewrites, cookies or redirects/
      );
      assert.equal(calls, 0);
      const publisher = createGitPublisher({
        repositoryPath: repo,
        access: session.access,
      });
      await assert.rejects(
        publisher.remoteBranchSha({ branch: "factory/test" }),
        /rewrites, cookies or redirects/
      );
      await assert.rejects(session.gh(["api", "user"]), /stopped/);
    }));

test("GIT_CONFIG cannot hide repository authentication from unattended preflight", () =>
  fixture(async ({ args, state }) => {
    const previous = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = "/dev/null";
    let calls = 0;
    try {
      await assert.rejects(
        writerAccess(args, {
          gh: async () => {
            calls++;
          },
          stateDirectory: state,
        }),
        /inherited GIT_CONFIG/
      );
      assert.equal(calls, 0);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG;
      else process.env.GIT_CONFIG = previous;
    }
  }));

for (const transport of ["fetch", "ls-remote", "push"])
  test(`URL-specific ambient authorization cannot reach git ${transport} in a legacy repository`, () =>
    fixture(async ({ args, repo, root, state }) => {
      const session = await writerAccess(args, {
        gh: async () => "fixture",
        stateDirectory: state,
      });
      git(
        repo,
        "config",
        "http.https://github.com/example/.extraHeader",
        "Authorization: synthetic-ambient"
      );
      // Exercise Git's URL matcher, rather than inspecting the injected environment alone.
      assert.equal(
        execFileSync(
          "git",
          [
            "config",
            "--get-urlmatch",
            "http.extraHeader",
            "https://github.com/example/fixture.git",
          ],
          {
            cwd: repo,
            env: { ...process.env, ...session.access.env },
            encoding: "utf8",
          }
        ).trim(),
        "Authorization: synthetic-ambient"
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      const marker = join(root, "network-attempt");
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (['fetch', 'ls-remote', 'push'].includes(args[0])) { fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected network'); process.exit(42); }
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const publisher = createGitPublisher({
          repositoryPath: repo,
          access: session.access,
        });
        const head = git(repo, "rev-parse", "HEAD");
        if (transport === "fetch")
          assert.throws(
            () =>
              resolveReviewComparison({
                repositoryPath: repo,
                head,
                baseBranch: "main",
                access: session.access,
              }),
            /URL-specific/
          );
        else
          await assert.rejects(
            transport === "push"
              ? publisher.publishBranch({
                  branch: "factory/test",
                  commit: head,
                  startingCommit: head,
                })
              : publisher.remoteBranchSha({ branch: "factory/test" }),
            /URL-specific/
          );
        await assert.rejects(readFile(marker), { code: "ENOENT" });
      } finally {
        process.env.PATH = previous;
      }
    }));

test("invalid token files cause zero GitHub accesses for all execution commands", () =>
  fixture(async ({ root, file, args }) => {
    const absent = join(root, "absent");
    const link = join(root, "link");
    await symlink(file, link);
    const directory = join(root, "directory");
    await mkdir(directory, { mode: 0o700 });
    for (const [path, contents, mode] of [
      [absent],
      [link],
      [directory],
      [file, "", 0o600],
      [file, "a b", 0o600],
      [file, "test", 0o644],
      [file, "test", 0o000],
    ]) {
      if (contents !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await writeFile(file, contents);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await chmod(file, mode);
      }
      for (const command of ["run", "explore", "review"]) {
        let calls = 0;
        const argv = [...args];
        argv[0] = command;
        argv[argv.indexOf("--writer-token-file") + 1] = path;
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(
          main(argv, {
            gh: async () => {
              calls++;
              throw new Error("must not call");
            },
          })
        );
        assert.equal(calls, 0);
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await chmod(file, 0o600);
    }
  }));

test("initial read and identity rejection stop before any further GitHub access", () =>
  fixture(async ({ args }) => {
    for (const rejectAt of [1, 2]) {
      let calls = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        main(args, {
          gh: async (_args, options) => {
            assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
            assert.equal(options.env.GITHUB_TOKEN, "");
            if (++calls === rejectAt)
              throw new Error("rejected synthetic-writer-canary");
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          },
        }),
        /GitHub access failed/
      );
      assert.equal(calls, rejectAt);
    }
  }));

test("unattended records explicit identity and blocks report calls after a discussion rejection", () =>
  fixture(async ({ args, state }) => {
    const calls = [];
    const output = [];
    const original = console.log;
    console.log = (line) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
          calls.push(argv);
          if (argv[0] === "issue")
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          if (argv[1] === "user") return "fixture-writer";
          throw new Error("rejected");
        },
        createPhaseRunner: (options) => {
          assert.ok(
            !JSON.stringify(options).includes("synthetic-writer-canary")
          );
          assert.equal(options.writerTokenFile, undefined);
          return {
            async run() {
              throw new Error("stop before publication");
            },
          };
        },
      });
      assert.equal(code, 1);
      const saved = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.deepEqual(saved.writerIdentity, {
        mode: "explicit-credential",
        login: "fixture-writer",
      });
      assert.equal(calls.length, 3); // report comment-list rejected; no POST or cleanup GitHub calls
      assert.ok(!JSON.stringify(saved).includes("synthetic-writer-canary"));
      assert.ok(!output.join("").includes("synthetic-writer-canary"));
    } finally {
      console.log = original;
    }
  }));

for (const operation of ["discussion", "labels", "PR", "report"])
  test(`a rejected ${operation} blocks every subsequent transport including push`, () =>
    fixture(async ({ args }) => {
      let calls = 0;
      await assert.rejects(
        main(args, {
          gh: async (argv, options) => {
            calls++;
            assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
            if (argv[0] === "issue")
              return JSON.stringify({
                title: "Fixture",
                body: "Work",
                comments: [],
              });
            if (argv[1] === "user") return "fixture-writer";
            throw new Error("rejected");
          },
          createWriters: async (options) => {
            const writers = await createImplementationWriters(options);
            const attempt = {
              discussion: () => writers.discussionReader(),
              labels: () =>
                writers.tracker.readIssueLabels({
                  repo: "example/fixture",
                  issue: 1,
                }),
              PR: () => writers.tracker.getPullRequest({ number: 1 }),
              report: () => writers.tracker.createComment(1, "report"),
            }[operation];
            await assert.rejects(attempt(), /GitHub access failed/);
            const stoppedAt = calls;
            await assert.rejects(
              writers.tracker.createComment(1, "later report"),
              /stopped/
            );
            await assert.rejects(
              writers.tracker.removeIssueLabel({
                repo: "example/fixture",
                issue: 1,
                label: "agent:in-progress",
              }),
              /stopped/
            );
            await assert.rejects(
              writers.publication.git.remoteBranchSha({
                branch: "factory/test",
              }),
              /stopped/
            );
            await assert.rejects(
              writers.publication.git.publishBranch({
                branch: "factory/test",
                commit: "x",
                startingCommit: "x",
              })
            );
            assert.equal(calls, stoppedAt);
            throw new Error("verified stop");
          },
        }),
        /verified stop/
      );
      assert.equal(calls, 3);
    }));

test("unattended treats a blank writer login as rejection without retry", () =>
  fixture(async ({ args }) => {
    let calls = 0;
    await assert.rejects(
      main(args, {
        gh: async (argv) => {
          calls++;
          return argv[0] === "issue"
            ? JSON.stringify({ title: "Fixture", body: "Work", comments: [] })
            : "";
        },
      }),
      /GitHub access failed/
    );
    assert.equal(calls, 2);
  }));

test("an unattended question records and reports only the designated writer despite ambient credentials", () =>
  fixture(async ({ args, state }) => {
    const previous = process.env.FACTORY_WRITER_TOKEN;
    const log = console.log;
    const output = [];
    process.env.FACTORY_WRITER_TOKEN = "synthetic-ambient-canary";
    console.log = (line) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
          if (argv[0] === "issue")
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          if (argv[1] === "user") return "fixture-writer";
          if (argv.includes("POST")) {
            assert.match(JSON.parse(options.input).body, /explicit-credential/);
            return JSON.stringify({ id: 1 });
          }
          return "[[]]";
        },
        createPhaseRunner: () => ({
          async run() {
            return { result: "question", questions: ["Fixture question"] };
          },
        }),
      });
      assert.equal(code, 3);
      const saved = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.deepEqual(saved.writerIdentity, {
        mode: "explicit-credential",
        login: "fixture-writer",
      });
      assert.ok(!output.join("").includes("synthetic-writer-canary"));
    } finally {
      console.log = log;
      if (previous === undefined) delete process.env.FACTORY_WRITER_TOKEN;
      else process.env.FACTORY_WRITER_TOKEN = previous;
    }
  }));

for (const transport of ["ls-remote", "push"])
  test(`rejected git ${transport} uses the designated credential and stops subsequent GitHub calls`, () =>
    fixture(async ({ args, root, repo }) => {
      const bin = join(root, "bin");
      await mkdir(bin);
      const marker = join(root, "git-rejection");
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === ${JSON.stringify(transport)}) {
  if (args[args[0] === 'ls-remote' ? 1 : args.length - 2] !== 'https://github.com/example/fixture.git') process.exit(43);
  const env = process.env;
  const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-writer-canary').toString('base64');
  const selected = spawnSync('/usr/bin/git', ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/example/fixture.git'], {encoding:'utf8'});
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({credential: selected.status === 0 && selected.stdout.trim() === expected, helper: env.GIT_CONFIG_VALUE_0, prompt: env.GIT_TERMINAL_PROMPT}));
  process.exit(42);
}
const result = spawnSync('/usr/bin/git', args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        let calls = 0;
        await assert.rejects(
          main(args, {
            gh: async (argv) => {
              calls++;
              return argv[0] === "issue"
                ? JSON.stringify({
                    title: "Fixture",
                    body: "Work",
                    comments: [],
                  })
                : "fixture-writer";
            },
            createWriters: async (options) => {
              const writers = await createImplementationWriters(options);
              const head = git(repo, "rev-parse", "HEAD");
              await assert.rejects(
                transport === "push"
                  ? writers.publication.git.publishBranch({
                      branch: "factory/test",
                      commit: head,
                      startingCommit: head,
                    })
                  : writers.publication.git.remoteBranchSha({
                      branch: "factory/test",
                    }),
                /GitHub access failed/
              );
              assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
                credential: true,
                helper: "",
                prompt: "0",
              });
              await assert.rejects(
                writers.tracker.createComment(1, "later report"),
                /stopped/
              );
              assert.equal(calls, 2);
              throw new Error("verified git stop");
            },
          }),
          /verified git stop/
        );
      } finally {
        process.env.PATH = previous;
      }
    }));

test(
  "writer file and credential are inaccessible in real agent, checks and baseline sandboxes",
  {
    skip: process.platform !== "darwin" || !sandboxExecAvailable(),
    timeout: 60000,
  },
  () =>
    fixture(async ({ root, repo, file }) => {
      const privateProxies = await mkdtemp(join(root, ".factory-push-hooks-"));
      const proxy = join(privateProxies, "pre-push");
      await writeFile(proxy, "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
        flag: "wx",
      });
      const codexHome = join(root, "codex");
      await mkdir(codexHome, { mode: 0o700 });
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
      const head = git(repo, "rev-parse", "HEAD");
      const runner = new SandcastlePhaseRunner({
        task: { id: "writer-boundary", request: "Fixture", input: { head } },
        repositoryPath: repo,
        branch: "factory/writer-boundary",
        model: "fixture",
        codexHome,
        checks: ["true"],
        runtimeDirectory: join(root, "runtime"),
        cacheDirectory: join(root, "cache"),
        diagnosticsDirectory: join(root, "diagnostics"),
      });
      const probe = `node -e 'const fs=require("node:fs"); if (["GH_TOKEN","GITHUB_TOKEN","GH_ENTERPRISE_TOKEN","GITHUB_ENTERPRISE_TOKEN","FACTORY_WRITER_TOKEN"].some(k=>process.env[k])) process.exit(10); for(const path of [${JSON.stringify(file)},${JSON.stringify(proxy)}]) { try { fs.readFileSync(path); process.exit(11); } catch(e) { if(!["EACCES","EPERM"].includes(e.code)) process.exit(12); } } try { fs.writeFileSync(${JSON.stringify(proxy)}, "spoof"); process.exit(13); } catch(e) { if(!["EACCES","EPERM"].includes(e.code)) process.exit(14); }'`;
      try {
        await runner.open(undefined, head);
        assert.equal((await runner.sandbox.exec(probe)).exitCode, 0);
        await runner.taskSandboxes.withChecks(async (sandbox) =>
          assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
        await runner.taskSandboxes.withBaselineChecks(head, async (sandbox) =>
          assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
      } finally {
        await runner.close();
        await rm(privateProxies, { recursive: true, force: true });
      }
    })
);
