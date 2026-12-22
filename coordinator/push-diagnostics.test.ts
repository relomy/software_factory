import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runObservedPush } from "./push-diagnostics.ts";
import { failureReason } from "./push-output.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const TAIL_FILE = "push-hook-output-tail.log";
const STDERR_TAIL_FILE = "push-output-tail.log";
const TOKEN_BODY = "AbCdEfGhIjKlMnOpQrStUvWz0123456789";
const TOKEN = `ghp_${TOKEN_BODY}`;

// A node script that writes `output` to stderr and exits with `exitCode`.
const nodeHook = (output: string, exitCode: number) =>
  `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(output)});\nprocess.exitCode = ${exitCode};\n`;

interface PushFixtureHooks {
  preReceive?: string;
}

interface PushFixture {
  push: (
    url?: string,
    env?: NodeJS.ProcessEnv,
    options?: string[],
    secrets?: readonly string[],
  ) => ReturnType<typeof runObservedPush>;
  diagnosticsDirectory: string;
  repo: string;
  remote: string;
  root: string;
}

// What a failed observed push throws.
interface PushError {
  message: string;
  code?: number | string;
  reason?: string;
  stderrOutputPath?: string;
}

// A work repository with one commit and a bare remote. `preReceive` is an optional hook script of the remote.
async function pushFixture(
  { preReceive }: PushFixtureHooks = {},
  body: (fixture: PushFixture) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), ".factory-push-output-test-")),
  );
  try {
    const repo = join(root, "work");
    const remote = join(root, "remote.git");
    createScratchRepo(repo);
    git(
      repo,
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-qm",
      "seed",
    );
    createScratchRepo(remote, { bare: true });
    if (preReceive)
      await writeFile(join(remote, "hooks", "pre-receive"), preReceive, {
        mode: 0o700,
      });
    const diagnosticsDirectory = join(root, "diagnostics", "task");
    const push = (
      url = remote,
      env: NodeJS.ProcessEnv = {},
      options: string[] = [],
      secrets: readonly string[] = [],
    ) =>
      runObservedPush({
        args: ["push", ...options, url, "HEAD:refs/heads/factory/diagnostic"],
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: "0",
          GIT_TERMINAL_PROMPT: "0",
          ...env,
        },
        diagnosticsDirectory,
        secrets,
      });
    await body({ push, diagnosticsDirectory, repo, remote, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const failure = async (promise: Promise<unknown>): Promise<PushError> => {
  try {
    await promise;
  } catch (error) {
    return error as PushError;
  }
  return assert.fail("push unexpectedly succeeded");
};

// Every four-character window of the token body: any one surviving is a leaked fragment.
const bodyFragments = [...TOKEN_BODY]
  .slice(3)
  .map((_, index) => TOKEN_BODY.slice(index, index + 4));
const assertNoFragment = (output: string) => {
  for (const fragment of bodyFragments)
    assert.ok(
      !output.includes(fragment),
      `token fragment ${fragment} survived`,
    );
};

// Bytes of the retained tail that are not the remote hook's own payload: Git's prefix and closing lines.
async function tailOverhead() {
  const payload = 100;
  let length: number | undefined;
  await pushFixture(
    { preReceive: nodeHook("a".repeat(payload), 1) },
    async ({ push }) => {
      const error = await failure(push());
      length = Buffer.byteLength(
        await readFile(error.stderrOutputPath!, "utf8"),
      );
    },
  );
  return length! - payload;
}

for (const offset of [1, 4, 17, 30, 35])
  test(`a token split ${offset} bytes into the 8 KiB window edge leaves no fragment`, async () => {
    const overhead = await tailOverhead();
    // The window edge falls `offset` bytes inside the token.
    const trailer = 8192 - overhead - TOKEN.length + offset;
    await pushFixture(
      {
        preReceive: nodeHook(
          `${"p".repeat(100)}${TOKEN}${"t".repeat(trailer)}`,
          1,
        ),
      },
      async ({ push }) => {
        const error = await failure(push());
        const output = await readFile(error.stderrOutputPath!, "utf8");
        assert.ok(Buffer.byteLength(output) <= 8192);
        assertNoFragment(output);
      },
    );
  });

test("a token cut by the capture window of very long output leaves no fragment", () => {
  // A token every 60 bytes in 600-byte lines, so every window edge lands inside a token or on a line.
  const unit = `${"-".repeat(20)}${TOKEN}`;
  const line = `${unit.repeat(10)}\n`;
  return pushFixture(
    { preReceive: nodeHook(line.repeat(200), 1) },
    async ({ push }) => {
      const error = await failure(push());
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.ok(Buffer.byteLength(output) <= 8192);
      assert.match(output, /\[REDACTED\]/u);
      assertNoFragment(output);
    },
  );
});

test("a remote progress line is not read as an HTTP status", () =>
  pushFixture(
    {
      preReceive:
        "#!/bin/sh\necho 'Resolving deltas: 100% (3/3)' >&2\nexit 1\n",
    },
    async ({ push }) => {
      const error = await failure(push());
      assert.equal(error.reason, undefined);
    },
  ));

// A real local HTTP server answering every request with `status`, so Git prints its own wording.
async function withHttpRemote(
  status: number,
  body: (url: string) => Promise<void>,
) {
  const server = createServer((request, response) => {
    response.writeHead(
      status,
      status === 401 ? { "WWW-Authenticate": 'Basic realm="fixture"' } : {},
    );
    response.end("rejected");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await body(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/example/fixture.git`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a Git HTTP failure names the response status, not a number from the URL", () =>
  pushFixture({}, ({ push }) =>
    withHttpRemote(403, async (url) => {
      const error = await failure(push(url));
      assert.equal(error.reason, "HTTP status 403");
    }),
  ));

test("a rejected credential is named when Git reports authentication failure", () =>
  pushFixture({}, ({ push }) =>
    withHttpRemote(401, async (url) => {
      const error = await failure(
        push(url, {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "!f() { echo username=u; echo password=p; }; f",
        }),
      );
      assert.equal(error.reason, "credential rejection");
    }),
  ));

test("a failed push keeps only the redacted stderr tail", () =>
  pushFixture(
    {
      preReceive: `#!/bin/sh\necho 'rejected by policy ${TOKEN}' >&2\nexit 1\n`,
    },
    async ({ push, diagnosticsDirectory }) => {
      const error = await failure(push());
      await assert.rejects(readFile(join(diagnosticsDirectory, TAIL_FILE)), {
        code: "ENOENT",
      });
      assert.equal(
        error.stderrOutputPath,
        join(diagnosticsDirectory, STDERR_TAIL_FILE),
      );
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /rejected by policy \[REDACTED\]/u);
      assertNoFragment(output);
    },
  ));

test("a rejected push retains redacted bounded Git stderr", () =>
  pushFixture(
    {
      preReceive: `#!/bin/sh\necho 'remote: rejected ${TOKEN} https://user:password@example.invalid/path' >&2\nexit 1\n`,
    },
    async ({ push }) => {
      const error = await failure(push());
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.ok(Buffer.byteLength(output) <= 8192);
      assert.match(output, /remote: rejected/u);
      assert.ok(!output.includes(TOKEN));
      assert.ok(!output.includes("user:password@"));
      assert.match(output, /https:\/\/\[REDACTED\]@example\.invalid/u);
    },
  ));

test("token prefixes are redacted in any letter case", () =>
  pushFixture(
    {
      preReceive: nodeHook(
        `remote: GHP_${TOKEN_BODY}\nremote: Github_Pat_${TOKEN_BODY}\n`,
        1,
      ),
    },
    async ({ push }) => {
      const error = await failure(push());
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /\[REDACTED\]/u);
      assertNoFragment(output);
    },
  ));

test("a base64 x-access-token credential is redacted outside an Authorization line", () => {
  const encoded = Buffer.from(`x-access-token:opaque-${TOKEN_BODY}`).toString(
    "base64",
  );
  return pushFixture(
    { preReceive: nodeHook(`trace: extraHeader=Basic ${encoded}\n`, 1) },
    async ({ push }) => {
      const error = await failure(push());
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.ok(!output.includes(encoded.slice(8, 28)));
      assert.match(output, /trace: extraHeader=\[REDACTED\]/u);
    },
  );
});

test("a local permission error is not a credential rejection", () =>
  assert.equal(
    failureReason("error: cannot open '.git/FETCH_HEAD': Permission denied"),
    undefined,
  ));

test("GitHub's refusal of the token's access is a credential rejection", () =>
  assert.equal(
    failureReason(
      "remote: Permission to example/fixture.git denied to fixture-user.",
    ),
    "credential rejection",
  ));

test("a successful observed push returns porcelain stdout", () =>
  pushFixture({}, async ({ push }) => {
    const result = await push(undefined, {}, ["--porcelain"]);
    assert.match(result.stdout, /refs\/heads\/factory\/diagnostic/u);
  }));

test("a successful push stores no output tail, however much stderr it wrote", () =>
  pushFixture(
    { preReceive: nodeHook("remote chatter for a push that succeeds\n", 0) },
    async ({ push, diagnosticsDirectory }) => {
      const result = await push(undefined, {}, ["--porcelain"]);
      assert.match(result.stdout, /refs\/heads\/factory\/diagnostic/u);
      for (const name of [TAIL_FILE, STDERR_TAIL_FILE])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(readFile(join(diagnosticsDirectory, name)), {
          code: "ENOENT",
        });
    },
  ));

test("a rejected push stores no installation token or credential URL", () => {
  const installation = `ghs_${TOKEN_BODY}`;
  const credentialUrl = `https://x-access-token:${installation}@github.com/example/fixture.git`;
  const lines = [
    `remote: token ${installation}`,
    `remote: fatal: unable to access '${credentialUrl}/': denied`,
    `Authorization: Bearer opaque-header-secret https://user:url-secret@github.com/example/fixture.git`,
  ];
  return pushFixture(
    {
      preReceive: nodeHook(`${lines.join("\n")}\n`, 1),
    },
    async ({ push }) => {
      const error = await failure(push());
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /fatal: unable to access/u);
      assert.match(output, /Authorization: \[REDACTED\]/u);
      assertNoFragment(output);
      for (const secret of [
        "ghs_",
        "x-access-token",
        "opaque-header-secret",
        "Bearer",
        "url-secret",
      ])
        assert.ok(!output.includes(secret), `${secret} survived`);
    },
  );
});

test("each push attempt removes an earlier attempt's output tails", () =>
  pushFixture(
    { preReceive: nodeHook("remote rejected\n", 1) },
    async ({ push, diagnosticsDirectory, remote }) => {
      const error = await failure(push());
      assert.ok(error.stderrOutputPath);
      await writeFile(join(remote, "hooks", "pre-receive"), nodeHook("", 0), {
        mode: 0o700,
      });
      await push();
      assert.deepEqual(await readdir(diagnosticsDirectory), []);
    },
  ));

test("removing an earlier output tail does not follow a symlink", () =>
  pushFixture({}, async ({ push, diagnosticsDirectory, root }) => {
    const target = join(root, "outside.log");
    await writeFile(target, "keep me");
    await mkdir(diagnosticsDirectory, { recursive: true });
    await symlink(target, join(diagnosticsDirectory, STDERR_TAIL_FILE));
    await symlink(target, join(diagnosticsDirectory, TAIL_FILE));
    await push();
    assert.deepEqual(await readdir(diagnosticsDirectory), []);
    assert.equal(await readFile(target, "utf8"), "keep me");
  }));

test("push stdout beyond execFile's 1 MiB default buffer fails the push", async () => {
  const marker = "stdout-marker-";
  await pushFixture({}, async ({ push, diagnosticsDirectory, root }) => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "push") {
  process.stderr.write("fixture stderr\\n");
  process.stdout.write(${JSON.stringify(marker)}.repeat(${Math.ceil((1024 * 1024 + 1) / marker.length)}), () => process.exit(0));
} else {
  const { spawnSync } = require("node:child_process");
  process.exit(spawnSync("/usr/bin/git", args, { stdio: "inherit" }).status ?? 1);
}
`,
      { mode: 0o700 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      const error = await failure(push());
      assert.equal(error.code, undefined);
      assert.ok(!error.message.includes(marker));
      assert.deepEqual(await readdir(diagnosticsDirectory), [STDERR_TAIL_FILE]);
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /fixture stderr/u);
      assert.ok(!output.includes(marker));
    } finally {
      process.env.PATH = previous;
    }
  });
});

// An opaque token that no prefix pattern matches, so only the session's secrets can redact it.
for (const mode of ["github-app", "explicit-credential"] as const)
  test(`a stderr tail holding each secret of a ${mode} session is redacted`, () => {
    const secrets = fakeWriterSession({
      mode,
      token: "opaque-fixture-writer-token",
    }).secrets();
    const leak = secrets.map((secret) => `leak: ${secret}\n`).join("");
    return pushFixture({ preReceive: nodeHook(leak, 1) }, async ({ push }) => {
      const error = await failure(push(undefined, {}, [], secrets));
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /leak: \[REDACTED\]/u);
      for (const secret of secrets)
        assert.ok(!output.includes(secret), `${secret} survived`);
    });
  });

// The remote's `[remote rejected] (reason)` goes to stdout under `--porcelain`; stderr only says the push failed.
test("a rejection reason printed only on stdout is kept in the push tail", () =>
  pushFixture({ preReceive: "#!/bin/sh\nexit 1\n" }, async ({ push }) => {
    const error = await failure(push(undefined, {}, ["--porcelain"]));
    const output = await readFile(error.stderrOutputPath!, "utf8");
    assert.match(output, /failed to push some refs/u);
    assert.match(
      output,
      /^!\t.*refs\/heads\/factory\/diagnostic.*\[remote rejected\] \(pre-receive hook declined\)$/mu,
    );
  }));

test("a secret in a rejected ref on stdout is redacted from the push tail", () =>
  pushFixture(
    { preReceive: "#!/bin/sh\nexit 1\n" },
    async ({ repo, remote, diagnosticsDirectory }) => {
      const error = await failure(
        runObservedPush({
          args: [
            "push",
            "--porcelain",
            remote,
            `HEAD:refs/heads/factory/${TOKEN}`,
          ],
          cwd: repo,
          env: { ...process.env, GIT_CONFIG_COUNT: "0" },
          diagnosticsDirectory,
        }),
      );
      const output = await readFile(error.stderrOutputPath!, "utf8");
      assert.match(output, /^!\t.*\[remote rejected\]/mu);
      assert.match(output, /factory\/\[REDACTED\]/u);
      assertNoFragment(output);
      assert.ok(Buffer.byteLength(output) <= 8192);
    },
  ));
