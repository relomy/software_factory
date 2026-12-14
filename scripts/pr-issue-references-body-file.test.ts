import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./pr-issue-references.mjs";

// `--body-file <path|->` checks a draft body before the pull request exists.

const script = fileURLToPath(
  new URL("./pr-issue-references.mjs", import.meta.url),
);

async function withApi(
  run: (apiUrl: string, requests: string[]) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.end(JSON.stringify({}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const apiEnv = (apiUrl: string) => ({
  GITHUB_REPOSITORY: "o/r",
  GITHUB_TOKEN: "t",
  GITHUB_API_URL: apiUrl,
});

test("checks a draft body without a pull request number", async () => {
  await withApi(async (apiUrl, requests) => {
    const errors: string[] = [];
    const read: string[] = [];
    const code = await main({
      argv: ["--body-file", "draft.md"],
      env: apiEnv(apiUrl),
      readFile: (path: string) => {
        read.push(path);
        return "Related work: #212";
      },
      error: (message: string) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.deepEqual(read, ["draft.md"]);
    assert.match(errors.join("\n"), /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/issues/212"]);
  });
});

test("passes a clean body without any API request", async () => {
  const code = await main({
    argv: ["--body-file", "-"],
    env: {},
    readFile: () => "Fixes #1\n\nRefs #2 and `#3`.",
    fetchJson: () => assert.fail("no lookup is needed"),
    error: () => {},
  });
  assert.equal(code, 0);
});

test("works without a token and asks for the repository when a lookup is needed", async () => {
  const calls: Array<[string, string | null]> = [];
  const code = await main({
    argv: ["--body-file", "d.md"],
    env: { GITHUB_REPOSITORY: "o/r" },
    readFile: () => "see #5",
    fetchJson: async (url, options) => {
      calls.push([
        String(url),
        new Headers(options?.headers).get("authorization"),
      ]);
      return Response.json({ pull_request: {} });
    },
    error: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    ["https://api.github.com/repos/o/r/issues/5", null],
  ]);
  const errors: string[] = [];
  const withoutRepository = await main({
    argv: ["--body-file", "d.md"],
    env: {},
    readFile: () => "see #5",
    error: (message: string) => errors.push(message),
  });
  assert.equal(withoutRepository, 1);
  assert.match(errors.join("\n"), /GITHUB_REPOSITORY/);
});

test("reports an unreadable file and rejects other arguments", async () => {
  const errors: string[] = [];
  const missing = await main({
    argv: ["--body-file", "/nonexistent/draft.md"],
    env: {},
    error: (message: string) => errors.push(message),
  });
  assert.equal(missing, 1);
  assert.match(errors.join("\n"), /ENOENT/);
  const usage: string[] = [];
  const results = await Promise.all(
    [["--body-file"], ["--other"], ["--body-file", "a", "b"]].map((argv) =>
      main({ argv, env: {}, error: (message: string) => usage.push(message) }),
    ),
  );
  assert.deepEqual(results, [1, 1, 1]);
  assert.equal(usage.filter((message) => /Usage/.test(message)).length, 3);
});

function runDraft(
  body: string,
  apiUrl: string,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [script, "--body-file", "-"],
      { env: { PATH: process.env.PATH, ...apiEnv(apiUrl) } },
      (error, _stdout, stderr) =>
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          stderr,
        }),
    );
    child.stdin?.end(body);
  });
}

test("running the script as a process checks a draft body from stdin", async () => {
  await withApi(async (apiUrl, requests) => {
    const bad = await runDraft("Related work: #212", apiUrl);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/issues/212"]);
    assert.equal((await runDraft("Fixes #212", apiUrl)).code, 0);
  });
});

test("running the script as a process passes a clean draft file", async () => {
  await withApi(async (apiUrl, requests) => {
    assert.equal((await runDraft("No references.", apiUrl)).code, 0);
    assert.deepEqual(requests, []);
  });
});
