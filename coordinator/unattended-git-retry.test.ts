// An unattended `git ls-remote` that fails is retried through the guard (#1239); push and fetch are attempted once.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher, createGuardedGit } from "./publication.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import { gitFailureReason } from "./push-output.ts";

// A `git` stand-in: the nth `ls-remote`/`push`/`fetch` call prints `script[n]` ({stderr, exit}) and the last entry repeats.
async function standIn(
  root: string,
  script: { stderr: string; exit: number }[],
) {
  const bin = join(root, "bin");
  const marker = join(root, "calls");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (['push', 'ls-remote', 'fetch'].includes(args[0])) {
  fs.appendFileSync(${JSON.stringify(marker)}, args[0] + '\\n');
  const count = fs.readFileSync(${JSON.stringify(marker)}, 'utf8').split('\\n').filter((l) => l === args[0]).length;
  const script = ${JSON.stringify(script)};
  const step = script[Math.min(count, script.length) - 1];
  if (step.exit !== 0) { console.error(step.stderr); process.exit(step.exit); }
  process.exit(0);
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
    { mode: 0o700 },
  );
  return {
    bin,
    calls: async () =>
      (await readFile(marker, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean),
  };
}

async function run(
  script: { stderr: string; exit: number }[],
  body: (context: {
    invoke: () => Promise<unknown>;
    session: Awaited<ReturnType<typeof unattendedWriterAccess>>;
    calls: () => Promise<string[]>;
    waits: number[];
    repo: string;
  }) => Promise<void>,
  onWait?: (session: { gitAccess: { reject(m?: string): Error } }) => void,
) {
  await fixture(async ({ fetch, args, root, repo, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async () => "fixture",
    });
    const stub = await standIn(root, script);
    const waits: number[] = [];
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: repo,
      access: session.gitAccess,
      wait: async (ms) => {
        waits.push(ms);
        onWait?.(session);
      },
    });
    const previous = process.env.PATH;
    process.env.PATH = `${stub.bin}:${previous}`;
    try {
      await body({
        invoke: () => publisher.remoteBranchSha({ branch: "factory/x" }),
        session,
        calls: stub.calls,
        waits,
        repo,
      });
    } finally {
      process.env.PATH = previous;
    }
  });
}

const FAIL = { stderr: "fatal: something odd", exit: 128 };
const OK = { stderr: "", exit: 0 };

for (const [name, stderr] of [
  ["no recognised reason", "fatal: something odd"],
  ["a 5xx", "fatal: unable to access: The requested URL returned error: 503"],
  ["a network reason", "fatal: unable to access: Could not resolve host: x"],
] as const)
  test(`ls-remote that fails once with ${name} and then succeeds keeps access open`, () =>
    run(
      [{ stderr, exit: 128 }, OK],
      async ({ invoke, session, calls, waits }) => {
        await invoke();
        assert.deepEqual(await calls(), ["ls-remote", "ls-remote"]);
        assert.deepEqual(waits, [1_000]);
        assert.equal(await session.gh(["pr", "view"]), "fixture");
      },
    ));

test("three failed ls-remote attempts stop access with the attempts in the message", () =>
  run([FAIL], async ({ invoke, session, calls, waits }) => {
    await assert.rejects(invoke(), (error: Error) => {
      assert.match(error.message, /git ls-remote;/);
      assert.match(error.message, /attempts=3/);
      return true;
    });
    assert.equal((await calls()).length, 3);
    assert.deepEqual(waits, [1_000, 3_000]);
    await assert.rejects(session.gh(["pr", "view"]), /stopped/);
  }));

test("the final message names the reason", () =>
  run(
    [
      {
        stderr: "fatal: unable to access: Could not resolve host: x",
        exit: 128,
      },
    ],
    async ({ invoke }) => {
      await assert.rejects(
        invoke(),
        /host could not be resolved; git ls-remote; category=process-exit; exit=128; attempts=3/,
      );
    },
  ));

for (const [name, stderr] of [
  [
    "a rejected credential",
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/x/'",
  ],
  ["a 401", "fatal: unable to access: The requested URL returned error: 401"],
  ["a 403", "fatal: unable to access: The requested URL returned error: 403"],
  ["a 404", "fatal: unable to access: The requested URL returned error: 404"],
] as const)
  test(`${name} stops access after one ls-remote attempt`, () =>
    run([{ stderr, exit: 128 }, OK], async ({ invoke, calls, waits }) => {
      await assert.rejects(invoke(), /attempts=1/);
      assert.equal((await calls()).length, 1);
      assert.deepEqual(waits, []);
    }));

test("a run aborted while waiting makes no further ls-remote attempt", () =>
  run(
    [FAIL, OK],
    async ({ invoke, calls }) => {
      await assert.rejects(invoke());
      assert.equal((await calls()).length, 1);
    },
    (session) => {
      session.gitAccess.reject("aborted");
    },
  ));

for (const operation of ["fetch", "push"] as const)
  test(`a failed ${operation} is attempted once`, () =>
    run([FAIL, OK], async ({ session, calls, waits, repo }) => {
      const git = createGuardedGit({
        repositoryPath: repo,
        remote: "origin",
        env: {},
        access: session.gitAccess,
        diagnosticsDirectory: undefined,
        secrets: () => [],
      });
      await assert.rejects(
        git(
          operation === "fetch"
            ? ["fetch", "origin"]
            : ["push", "origin", "HEAD"],
        ),
        (error: Error) => !/attempts=/.test(error.message),
      );
      assert.deepEqual(await calls(), [operation]);
      assert.deepEqual(waits, []);
    }));

test("each network reason is recognised and nothing else crosses the boundary", () => {
  const cases: [string, string][] = [
    [
      "fatal: unable to access 'https://h/': Could not resolve host: h",
      "host could not be resolved",
    ],
    [
      "fatal: unable to access 'https://h/': Failed to connect to h port 443: Connection refused",
      "connection refused",
    ],
    [
      "fatal: unable to access 'https://h/': Failed to connect to h port 443 after 0 ms: Could not connect to server",
      "could not connect to the server",
    ],
    [
      "fatal: unable to access 'https://h/': Recv failure: Connection reset by peer",
      "connection reset",
    ],
    [
      "fatal: unable to access 'https://h/': Connection timed out after 300 milliseconds",
      "connection timed out",
    ],
    [
      "fatal: unable to access 'https://h/': SSL certificate problem: unable to get local issuer certificate",
      "TLS failure",
    ],
    [
      "fatal: the remote end hung up unexpectedly",
      "connection closed by the remote",
    ],
  ];
  for (const [stderr, reason] of cases)
    assert.equal(gitFailureReason({ stderr }), reason, stderr);
  const message = gitFailureReason({
    stderr:
      "fatal: unable to access 'https://user:s3cret@github.com/a/b': Could not resolve host: github.com /Users/me/path",
  });
  assert.equal(message, "host could not be resolved");
  assert.equal(
    gitFailureReason({
      stderr: "error: RPC failed; HTTP 502\nConnection timed out",
    }),
    "HTTP status 502",
  );
  assert.equal(
    gitFailureReason({ stderr: "Connection timed out after 300 ms; port 503" }),
    "connection timed out",
  );
});

test("a repository name that holds a TLS word is not read as a TLS failure", () => {
  assert.equal(
    gitFailureReason({
      stderr:
        "remote: Repository not found.\nfatal: repository 'https://github.com/acme/schannel-proxy/' not found",
    }),
    undefined,
  );
});

test("OpenSSL 3's early end of file and an HTTP/2 stream closed uncleanly are a connection the remote closed", () => {
  for (const stderr of [
    "fatal: unable to access 'https://h/': SSL_read: error:0A000126:SSL routines::unexpected eof while reading, errno 0",
    "fatal: unable to access 'https://h/': HTTP/2 stream 1 was not closed cleanly: INTERNAL_ERROR (err 2)",
  ])
    assert.equal(
      gitFailureReason({ stderr }),
      "connection closed by the remote",
      stderr,
    );
});
