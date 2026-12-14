// Legacy unattended push: each pre-push hook and transport outcome, observed without raw diagnostics.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  fixture,
  HUSKY_FIXTURE_HOOK,
  huskyDispatcher,
  unattendedWriterAccess,
} from "./unattended-fixture.ts";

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
  test(`legacy unattended push distinguishes ${scenario} without raw diagnostics`, () =>
    fixture(async ({ fetch, args, root, repo, state }) => {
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
        { mode: scenario === "non-executable" ? 0o600 : 0o700 },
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
            { mode: 0o700 },
          );
        await writeFile(join(repo, "pre-push"), HUSKY_FIXTURE_HOOK);
      }
      if (scenario === "absent") await rm(join(hooks, "pre-push"));
      git(repo, "config", "core.hooksPath", ".hooks");
      git(repo, "add", ".");
      git(repo, "commit", "--allow-empty", "-qm", "fixture hook");
      const commit = git(repo, "rev-parse", "HEAD");
      createScratchRepo(remote, { bare: true });
      if (scenario === "remote-rejection")
        await writeFile(
          join(remote, "hooks", "pre-receive"),
          `#!/bin/sh\nexit 1\n`,
          { mode: 0o700 },
        );
      if (scenario === "up-to-date") {
        git(remote, "fetch", "-q", repo, commit);
        git(remote, "update-ref", "refs/heads/factory/diagnostic", commit);
      }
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
          { mode: 0o700 },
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
        { mode: 0o700 },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      const publisher = createGitPublisher({
        secrets: () => [],
        repositoryPath: repo,
        access: session.gitAccess,
        diagnosticsDirectory: join(state, "diagnostics", "push-test"),
      });
      const invoke = (): Promise<{ branch: string; prePush?: string }> =>
        publisher.publishBranch({
          branch: "factory/diagnostic",
          commit,
          startingCommit: commit,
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
            scenario,
          );
          const tailFile = join(
            state,
            "diagnostics",
            "push-test",
            "push-hook-output-tail.log",
          );
          let outputPath: string | undefined;
          await assert.rejects(invoke(), (error: Error) => {
            assert.match(error.message, new RegExp(`pre-push=${observation}`));
            if (hookRejected) {
              outputPath = /hook-output=([^) ;\s]+)/u.exec(error.message)?.[1];
              assert.ok(
                outputPath,
                "failure includes the retained output path",
              );
            } else assert.doesNotMatch(error.message, /hook-output=/u);
            assert.equal(error.cause, undefined);
            assert.equal(session.gitAccess.signal.reason, error);
            assert.doesNotMatch(
              error.stack + JSON.stringify(error),
              /synthetic|Authorization|Basic|diagnostic-canary|stderr|stdout/,
            );
            return true;
          });
          if (hookRejected) {
            assert.ok(outputPath);
            const output = await readFile(outputPath, "utf8");
            assert.ok(Buffer.byteLength(output) <= 8192);
            assert.doesNotMatch(
              output,
              /excess-marker|synthetic-writer-canary/,
            );
            assert.match(output, /\[REDACTED\]/u);
            if (scenario === "hook-failure")
              assert.match(output, /excess-marker|x{100}/u);
          } else
            // The retained tail is hook output; a push that failed without a hook failure leaves none.
            await assert.rejects(readFile(tailFile), { code: "ENOENT" });
          await assert.rejects(
            session.gh(["pr", "view"]),
            {
              "hook-failure": /stopped after hook failure/,
              "hook-signal": /stopped after hook failure/,
              "http-failure": /stopped after HTTP status 403: git push/,
              "credential-failure": /stopped after credential rejection/,
            }[scenario] ?? /stopped after GitHub access failure/,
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
            commit,
          );
        else
          assert.equal(
            git(
              remote,
              "for-each-ref",
              "--format=%(objectname)",
              "refs/heads/factory/diagnostic",
            ),
            "",
          );
      } finally {
        process.env.PATH = previous;
      }
    }));
