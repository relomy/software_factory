// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGhRunner } from "./gh.ts";

/** A rejected gh call, as far as these tests read it. */
interface GhFailure {
  status?: number;
  exitCode?: number;
  requestId?: string;
  message: string;
}

test("a cancelled coordinator stops a GitHub command through its abort signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const gh = createGhRunner({ command: process.execPath });
  await assert.rejects(gh(["-e", ""], { signal: controller.signal }), {
    name: "AbortError",
  });
});

test("a GitHub command does not inherit Langfuse variables", async () => {
  const names = [
    "LANGFUSE_SECRET_KEY",
    "LANGFUSE_PUBLIC_KEY",
    "LANGFUSE_ENABLED",
  ];
  const saved = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  for (const name of names) process.env[name] = "synthetic-value";
  try {
    const gh = createGhRunner({ command: process.execPath });
    const out = await gh([
      "-e",
      "process.stdout.write(Object.keys(process.env).filter((k) => k.startsWith('LANGFUSE_')).join(','))",
    ]);
    assert.equal(out, "");
  } finally {
    for (const name of names)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  }
});

test("real runner executes the configured gh executable with env and stdin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-"));
  try {
    const script = join(dir, "gh");
    await writeFile(
      script,
      '#!/bin/sh\nprintf "%s|%s|" "$GH_TOKEN" "$*"\ncat\n',
    );
    await chmod(script, 0o755);
    const run = createGhRunner({ command: script, env: { GH_TOKEN: "abc" } });
    assert.equal(await run(["a", "b"], { input: "in" }), "abc|a b|in");
    const failing = join(dir, "bad");
    await writeFile(failing, "#!/bin/sh\necho oops >&2\nexit 3\n");
    await chmod(failing, 0o755);
    await assert.rejects(createGhRunner({ command: failing })(["x"]), /oops/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real runner exposes a bounded HTTP status without changing the failure message or exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-status-"));
  try {
    const failing = join(dir, "bad");
    await writeFile(
      failing,
      "#!/bin/sh\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n",
    );
    await chmod(failing, 0o755);
    await assert.rejects(
      createGhRunner({ command: failing })(["api"]),
      (error: GhFailure) => {
        assert.equal(error.status, 404);
        assert.equal(error.exitCode, 1);
        assert.match(error.message, /gh: Not Found \(HTTP 404\)/);
        return true;
      },
    );
    const noCode = join(dir, "no-code");
    await writeFile(
      noCode,
      "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n",
    );
    await chmod(noCode, 0o755);
    await assert.rejects(
      createGhRunner({ command: noCode })(["api"]),
      (error: GhFailure) => {
        assert.equal(Object.hasOwn(error, "status"), false);
        assert.equal(error.exitCode, 1);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// gh's API debug log (`GH_DEBUG=api`) on stderr: one block per request, `< ` before each response header.
const response = (requestId?: string) =>
  `> GET /repos/o/r/issues/1/events HTTP/1.1\n> Authorization: token ████\n\n< HTTP/1.1 403 Forbidden\n${requestId ? `< X-Github-Request-Id: ${requestId}\n` : ""}\n{"message":"Forbidden"}\n\n`;

test("real runner exposes GitHub's request ID of the failed request from gh's API debug log", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-request-id-"));
  try {
    const cases: { name: string; log: string; expected?: string }[] = [
      {
        name: "one",
        log: response("0A1B:2C3D:4E5F"),
        expected: "0A1B:2C3D:4E5F",
      },
      {
        name: "last-page",
        log: response("0A1B:0001") + response("0A1B:0002"),
        expected: "0A1B:0002",
      },
      { name: "earlier-page-only", log: response("0A1B:0001") + response() },
      { name: "malformed", log: response("synthetic secret") },
      { name: "no-debug-log", log: "" },
    ];
    await Promise.all(
      cases.map(async ({ name, log, expected }) => {
        const failing = join(dir, name);
        const stderr = `${log}gh: Forbidden (HTTP 403)\n`;
        await writeFile(
          failing,
          `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exitCode = 1;\n`,
        );
        await chmod(failing, 0o755);
        await assert.rejects(
          createGhRunner({ command: failing })(["api"]),
          (error: GhFailure) => {
            assert.equal(error.status, 403);
            if (expected === undefined)
              assert.equal(Object.hasOwn(error, "requestId"), false);
            else assert.equal(error.requestId, expected);
            return true;
          },
        );
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const FORBIDDEN = "Resource not accessible by integration";
const DOCS = "https://docs.github.com/rest";
const BODY = JSON.stringify({ message: FORBIDDEN, documentation_url: DOCS });

// What the installed `gh` prints for a 403: `gh api` puts the response body on stdout (wrapped in an array with
// `--slurp`) and `gh: … (HTTP 403)` on stderr; the `pr` subcommands print `HTTP 403: … (<url>)` and no body.
for (const { name, args, stdout, stderr, documentationUrl } of [
  {
    name: "a pr subcommand's HTTP 403 line",
    args: ["pr", "ready"],
    stdout: "",
    stderr: `* Request took 1ms\nHTTP 403: ${FORBIDDEN} (https://api.github.com/graphql)`,
    documentationUrl: undefined,
  },
  {
    name: "a gh: line with no response body",
    args: ["pr", "edit"],
    stdout: "",
    stderr: `gh: ${FORBIDDEN} (HTTP 403)`,
    documentationUrl: undefined,
  },
  {
    name: "a paginated, slurped api body",
    args: ["api"],
    stdout: `[${BODY}]`,
    stderr: `gh: ${FORBIDDEN} (HTTP 403)`,
    documentationUrl: DOCS,
  },
  {
    name: "a slurped api body after a good page",
    args: ["api"],
    stdout: `[[{"id":1}],${BODY}]`,
    stderr: `gh: ${FORBIDDEN} (HTTP 403)`,
    documentationUrl: DOCS,
  },
])
  test(`real runner reads GitHub's 403 reason from ${name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "fake-gh-forbidden-"));
    try {
      const failing = join(dir, "bad");
      await writeFile(
        failing,
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(`${stderr}\n`)});\nprocess.exitCode = 1;\n`,
      );
      await chmod(failing, 0o755);
      await assert.rejects(
        createGhRunner({ command: failing })(args),
        (
          error: GhFailure & {
            githubMessage?: string;
            documentationUrl?: string;
          },
        ) => {
          assert.equal(error.status, 403);
          assert.equal(error.githubMessage, FORBIDDEN);
          assert.equal(error.documentationUrl, documentationUrl);
          return true;
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test("real runner reads HTTP 503 from a pull request command", async () => {
  const gh = createGhRunner({ command: process.execPath });
  await assert.rejects(
    gh([
      "-e",
      "console.error('HTTP 503: Service Unavailable (https://api.github.com/graphql)'); process.exitCode = 1",
      "pr",
      "view",
    ]),
    { status: 503, exitCode: 1 },
  );
});

test("real runner ignores incidental and out-of-range HTTP status mentions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-status-trailing-"));
  try {
    await Promise.all(
      [
        ["mention", "see http 404 docs\\ngh: Forbidden (HTTP 403)", 403],
        [
          "earlier-marker",
          "Earlier (HTTP 404)\\ngh: Forbidden (HTTP 403)",
          403,
        ],
        ["missing-marker", "see HTTP 404 docs", undefined],
        ["out-of-range", "gh: Error (HTTP 999)", undefined],
      ].map(async ([name, stderr, expected]) => {
        const failing = join(dir, name as string);
        await writeFile(
          failing,
          `#!/bin/sh\nprintf '%b\\n' '${stderr}' >&2\nexit 1\n`,
        );
        await chmod(failing, 0o755);
        await assert.rejects(
          createGhRunner({ command: failing })(["api"]),
          (error: GhFailure) => {
            if (expected === undefined)
              assert.equal(Object.hasOwn(error, "status"), false);
            else assert.equal(error.status, expected);
            return true;
          },
        );
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
