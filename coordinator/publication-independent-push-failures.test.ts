// The validated push of independent publication under an unattended session: each transport outcome is classified
// without raw diagnostics, the push never dispatches a hook, and a failure stops later GitHub access.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher } from "./publication.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const ref = "refs/heads/factory/diagnostic";

interface Plan {
  stop: RegExp;
  message: RegExp;
  stderr?: string;
  terminate?: string;
}

// What git prints for each failure, and what the session's later calls say about why access stopped.
const scenarios = {
  "remote-rejection": {
    stop: /stopped after GitHub access failure/u,
    message:
      /^Unattended GitHub access failed \(git push; category=process-exit; exit=1; push-output=\S+\)/u,
  },
  "http-failure": {
    stop: /stopped after HTTP status 403: git push/u,
    message:
      /^Unattended GitHub access failed \(HTTP status 403; git push; category=process-exit; exit=128; push-output=\S+\)/u,
    stderr:
      "fatal: unable to access 'https://github.com/example/fixture.git/': The requested URL returned error: 403",
  },
  "credential-failure": {
    stop: /stopped after credential rejection/u,
    message:
      /^Unattended GitHub access failed \(credential rejection; git push; category=process-exit; exit=128; push-output=\S+\)/u,
    stderr:
      "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/example/fixture.git/'",
  },
  "process-exit": {
    stop: /stopped after GitHub access failure/u,
    message:
      /^Unattended GitHub access failed \(git push; category=process-exit; exit=7; push-output=\S+\)/u,
    terminate: "process.exit(7)",
  },
  "process-signal": {
    stop: /stopped after GitHub access failure/u,
    message:
      /^Unattended GitHub access failed \(git push; category=command-failure; exit=unknown; push-output=\S+\)/u,
    terminate: "process.kill(process.pid, 'SIGTERM')",
  },
} satisfies Record<string, Plan>;

const names = [
  "success",
  ...(Object.keys(scenarios) as (keyof typeof scenarios)[]),
] as const;

for (const scenario of names)
  test(`the validated push under an unattended session distinguishes ${scenario} without raw diagnostics`, () =>
    fixture(async ({ fetch, args, root, repo, state }) => {
      const remote = join(root, "remote.git");
      createScratchRepo(remote, { bare: true });
      if (scenario === "remote-rejection")
        await writeFile(
          join(remote, "hooks", "pre-receive"),
          "#!/bin/sh\necho 'remote: rejected by the fixture' >&2\nexit 1\n",
          { mode: 0o700 },
        );
      const startingCommit = git(repo, "rev-parse", "HEAD");
      const runRepository = await initializeRunRepository({
        sourcePath: repo,
        startingCommit,
        runId: "run-1",
        taskId: "issue-8",
        taskRef: "refs/heads/factory-work",
        directory: join(root, "runtime"),
        git,
        record: async () => {},
      });
      await writeFile(join(runRepository.repositoryPath, "f.txt"), "two\n");
      git(runRepository.repositoryPath, "add", ".");
      git(
        runRepository.repositoryPath,
        ...["-c", "user.name=Factory", "-c", "user.email=f@example.invalid"],
        ...["commit", "-q", "-m", "two"],
      );
      const commit = git(runRepository.repositoryPath, "rev-parse", "HEAD");
      git(
        runRepository.repositoryPath,
        "update-ref",
        "refs/heads/factory-work",
        commit,
      );

      let ghCalls = 0;
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          ghCalls++;
          return "fixture";
        },
      });
      const bin = join(root, "bin");
      const attempts = join(root, "attempts");
      await mkdir(bin);
      const plan: Partial<Plan> =
        scenario === "success" ? {} : scenarios[scenario];
      // Translate only the approved destination to the local remote; fail the push as the scenario says.
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  const at = args[0] === 'push' ? args.length - 2 : 1;
  if (args[at] !== 'https://github.com/example/fixture.git') process.exit(92);
  const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-writer-canary').toString('base64');
  const selected = spawnSync('/usr/bin/git', ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/example/fixture.git'], {encoding:'utf8'});
  if (selected.status !== 0 || selected.stdout.trim() !== expected) process.exit(91);
  args[at] = ${JSON.stringify(remote)};
  if (args[0] === 'push') {
    fs.appendFileSync(${JSON.stringify(attempts)}, JSON.stringify(args) + '\\n');
    console.error('Authorization: synthetic-writer-canary /Users/diagnostic-canary/operator');
    ${plan.stderr ? `console.error(${JSON.stringify(plan.stderr)}); process.exit(128);` : ""}
    ${plan.terminate ? `${plan.terminate};` : ""}
  }
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const diagnosticsDirectory = join(state, "diagnostics", "push-test");
        const publisher = createGitPublisher({
          secrets: () => [],
          repositoryPath: repo,
          access: session.gitAccess,
          diagnosticsDirectory,
        });
        const invoke = () =>
          publisher.publishBranch({
            branch: "factory/diagnostic",
            commit,
            startingCommit,
            runRepository,
            requireAbsent: true,
          });
        if (scenario === "success") {
          assert.equal((await invoke()).commit, commit);
          assert.equal(git(remote, "rev-parse", ref), commit);
        } else {
          await assert.rejects(invoke(), (error: Error) => {
            assert.match(error.message, scenarios[scenario].message);
            assert.equal(error.cause, undefined);
            assert.equal(session.gitAccess.signal.reason, error);
            assert.doesNotMatch(
              error.stack + JSON.stringify(error),
              /synthetic|Authorization|Basic|diagnostic-canary/u,
            );
            return true;
          });
          const tail = await readFile(
            join(diagnosticsDirectory, "push-output-tail.log"),
            "utf8",
          );
          assert.match(tail, /Authorization: \[REDACTED\]/u);
          assert.doesNotMatch(tail, /synthetic-writer-canary/u);
          await assert.rejects(
            session.gh(["pr", "view"]),
            scenarios[scenario].stop,
          );
          await assert.rejects(invoke(), /stopped/u);
          assert.equal(ghCalls, 0);
          assert.throws(() => git(remote, "rev-parse", ref));
        }
        // One push attempt, with the target's hook dispatch and submodule recursion disabled.
        const pushes = (await readFile(attempts, "utf8")).trim().split("\n");
        assert.equal(pushes.length, 1);
        assert.ok((JSON.parse(pushes[0]!) as string[]).includes("--no-verify"));
      } finally {
        process.env.PATH = previous;
      }
    }));
