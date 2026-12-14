// Unattended gh failures: sandbox read-root discovery, and the safe diagnostics that stop all later access.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import type { PathLike, StatOptions } from "node:fs";
import fs, { writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createGhRunner } from "./gh.ts";
import type { Gh } from "./cli-dependencies.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

for (const code of ["ENOENT", "EACCES"])
  test(`sandbox read-root discovery handles listed-entry ${code} safely`, (t) =>
    fixture(async ({ fetch, args, root, state }) => {
      const bin = join(root, "tools");
      await mkdir(bin);
      const listed = join(bin, "vanishing");
      await writeFile(listed, "fixture");
      const original = fs.lstat;
      let observed = false;
      const mock = t.mock.method(
        fs,
        "lstat",
        async (path: PathLike, ...options: [StatOptions?]) => {
          if (path === listed) {
            observed = true;
            if (code === "ENOENT") await rm(listed);
            else
              throw Object.assign(new Error("unexpected filesystem failure"), {
                code,
              });
          }
          return original(path, ...options);
        },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:/usr/bin`;
      let calls = 0;
      try {
        const session = unattendedWriterAccess(args, {
          stateDirectory: state,
          fetch,
          gh: async () => {
            calls++;
            return "fixture";
          },
        });
        if (code === "ENOENT") await (await session).gh(["pr", "view"]);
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
  fixture(async ({ fetch, args, state, root }) => {
    const script = join(root, "failed-gh");
    await writeFile(
      script,
      `#!${process.execPath}\nconsole.error('Authorization: Bearer synthetic-writer-canary /Users/diagnostic-canary/operator');\nconsole.log('diagnostic-canary stdout');\nprocess.exit(7);\n`,
      { mode: 0o700 },
    );
    const runner = createGhRunner({ command: script });
    let calls = 0;
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: (...input) => {
        calls++;
        return runner(...input);
      },
    });
    await assert.rejects(
      session.gh(["issue", "view", "diagnostic-canary-argument"]),
      (error: Error) => {
        assert.match(
          error.message,
          /gh issue view; category=process-exit; exit=7/,
        );
        assert.equal(session.gitAccess.signal.reason, error);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(
          error.stack + JSON.stringify(error),
          /synthetic|Authorization|diagnostic-canary|Bearer/,
        );
        return true;
      },
    );
    await assert.rejects(
      session.gh(["pr", "view"]),
      /stopped after GitHub access failure/,
    );
    assert.throws(
      () => session.gitAccess.assertActive(),
      /stopped after GitHub access failure/,
    );
    assert.equal(calls, 1);
  }));

for (const [label, expected] of [
  ["explore reference read", "explore reference read"],
  ["explore issue read", "explore issue read"],
  ["relomy/secret-repo issues/9", "api request"],
  [undefined, "api request"],
] satisfies [string | undefined, string][])
  test(`unattended failure of an api call labelled ${JSON.stringify(label)} reports ${expected} and never the endpoint`, () =>
    fixture(async ({ fetch, args, state }) => {
      const seen: Parameters<Gh>[1][] = [];
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async (_argv, options) => {
          seen.push(options);
          throw Object.assign(new Error("Not Found"), { exitCode: 1 });
        },
      });
      await assert.rejects(
        session.gh(["api", "repos/relomy/secret-repo/issues/9"], {
          operation: label,
        }),
        (error: Error) => {
          assert.equal(
            error.message,
            `Unattended GitHub access failed (gh ${expected}; category=process-exit; exit=1); no further GitHub calls permitted`,
          );
          assert.doesNotMatch(error.message, /secret-repo|issues\/9/);
          return true;
        },
      );
      // The label is a host-side diagnostic and never reaches the gh runner.
      assert.ok(seen[0]);
      assert.equal(seen[0].operation, undefined);
    }));

for (const [failure, category] of [
  [{ code: "ENOENT" }, "unavailable"],
  [{ code: "ETIMEDOUT" }, "timeout"],
  [{ code: "ABORT_ERR" }, "aborted"],
  [{ code: "secret-code", status: "secret-status" }, "command-failure"],
  [{ code: "toString", exitCode: "secret-exit" }, "command-failure"],
])
  test(`unattended ${category} diagnostics stop all later access`, () =>
    fixture(async ({ fetch, args, state }) => {
      let calls = 0;
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          calls++;
          throw Object.assign(new Error("secret-cause"), failure, {
            stderr: "secret-stderr",
            stdout: "secret-stdout",
          });
        },
      });
      await assert.rejects(session.gh(["pr", "view"]), (error: Error) => {
        assert.match(
          error.message,
          new RegExp(`gh pr view; category=${category}; exit=unknown`),
        );
        assert.equal(session.gitAccess.signal.reason, error);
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
    /stopped after HTTP status 404: gh pr view$/,
  ],
  [
    "a rejected token",
    "gh: Bad credentials (HTTP 401)",
    /stopped after HTTP status 401: gh pr view$/,
  ],
] satisfies [string, string, RegExp][])
  test(`unattended stop names ${name} as the later-call reason`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          const status = /HTTP(?: error)? (\d{3})/u.exec(stderr)?.[1];
          throw Object.assign(new Error(`gh api failed (exit 1): ${stderr}`), {
            exitCode: 1,
            ...(status ? { status: Number(status) } : {}),
          });
        },
      });
      await assert.rejects(session.gh(["pr", "view"]));
      await assert.rejects(session.gh(["pr", "view"]), wording);
    }));
