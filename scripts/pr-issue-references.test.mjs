import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkIssueReferences,
  main,
  parseIssueReferences,
} from "./pr-issue-references.mjs";

test("accepts closing keywords and explicit non-closing markers in any case", async () => {
  const body = "FIXES #1\ncloses #2\nResolves #3\nRefs #4\nPART OF #5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ marked }) => marked),
    [true, true, true, true, true]
  );
  assert.deepEqual(await checkIssueReferences(body, async () => false), []);
});

test("ignores references in inline, fenced and indented code", () => {
  const body = "See `#1` and ``#2``.\n\n```md\n#3\n```\n\n    #4\n\n#5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [5]
  );
});

test("ignores cross-repository references and pull request numbers", async () => {
  const body = "See owner/repo#1 and #2";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [2]
  );
  assert.deepEqual(
    await checkIssueReferences(body, async (number) => number === 2),
    []
  );
});

test("rejects unmarked issue references while allowing no references", async () => {
  assert.deepEqual(
    await checkIssueReferences("Related work: #212", async () => false),
    [212]
  );
  assert.deepEqual(
    await checkIssueReferences("No issue is required.", async () => false),
    []
  );
});

const numbers = (body) =>
  parseIssueReferences(body).map(({ number }) => number);

test("an inline span at the start of a line does not make it indented code", async () => {
  assert.deepEqual(numbers("`a` #4 `b`"), [4]);
  assert.deepEqual(
    await checkIssueReferences("`foo` Related work: #212", async () => false),
    [212]
  );
});

test("indented code needs a blank line before it and no enclosing list", () => {
  assert.deepEqual(numbers("- a\n    - Related #7"), [7]);
  assert.deepEqual(numbers("- a\n\n    continued #8"), [8]);
  assert.deepEqual(numbers("text\n    lazy #9"), [9]);
  assert.deepEqual(
    numbers("#1 start\n\n    code #2\n\n    more #3\n\nend #4"),
    [1, 4]
  );
  assert.deepEqual(numbers("    #5\n\n#6"), [6]);
  assert.deepEqual(numbers("- a\n\nparagraph\n\n    code #10"), []);
});

test("accepts a colon and emphasis around markers", () => {
  const body = "Fixes: #1\n**Fixes** #2\n**Fixes:** #3\nRefs: #4\n_Part of_ #5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ marked }) => marked),
    [true, true, true, true, true]
  );
  assert.deepEqual(
    parseIssueReferences("Related: #6").map(({ marked }) => marked),
    [false]
  );
});

test("ignores references in HTML comments, including multi-line ones", () => {
  assert.deepEqual(numbers("a <!-- see #9 --> #1"), [1]);
  assert.deepEqual(numbers("<!--\nsee #9\n-->\n#2"), [2]);
});

// Loopback stand-in for the REST API: `/pulls/N` returns the PR's current body,
// `/issues/N` answers the issue lookup with `issueStatus`.
async function withApi(
  { body = "", pullStatus = 200, issueStatus = 200 },
  run
) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const isPull = request.url.includes("/pulls/");
    response.statusCode = isPull ? pullStatus : issueStatus;
    response.end(JSON.stringify(isPull ? { body } : {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const apiEnv = (apiUrl) => ({
  GITHUB_REPOSITORY: "o/r",
  GITHUB_TOKEN: "t",
  GITHUB_API_URL: apiUrl,
  PR_NUMBER: "7",
});

function runScript(env, args = []) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        fileURLToPath(new URL("./pr-issue-references.mjs", import.meta.url)),
        ...args,
      ],
      { env: { PATH: process.env.PATH, ...env } },
      (error, _stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stderr })
    );
  });
}

test("main reads the current body from the API and names references that need a marker", async () => {
  await withApi({ body: "Related work: #212" }, async (apiUrl, requests) => {
    const errors = [];
    const code = await main({
      env: apiEnv(apiUrl),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/pulls/7", "/repos/o/r/issues/212"]);
  });
});

test("main passes on a marked body and on an empty one", async () => {
  await withApi({ body: "Fixes #212" }, async (apiUrl) => {
    assert.equal(await main({ env: apiEnv(apiUrl), error: () => {} }), 0);
  });
  await withApi({ body: null }, async (apiUrl, requests) => {
    assert.equal(await main({ env: apiEnv(apiUrl), error: () => {} }), 0);
    assert.deepEqual(requests, ["/repos/o/r/pulls/7"]);
  });
});

test("main sends the token and uses an injected fetch", async () => {
  const calls = [];
  const code = await main({
    env: apiEnv("https://api.example"),
    fetchJson: async (url, options) => {
      calls.push([url, options.headers.authorization]);
      return { ok: true, json: async () => ({ body: "Closes #3" }) };
    },
    error: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    ["https://api.example/repos/o/r/pulls/7", "Bearer t"],
  ]);
});

test("main fails closed when the body cannot be fetched", async () => {
  await withApi({ pullStatus: 404 }, async (apiUrl) => {
    const errors = [];
    const code = await main({
      env: apiEnv(apiUrl),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /Could not read pull request #7.*404/);
  });
});

test("main fails closed without a pull request number", async () => {
  const errors = [];
  const env = { ...apiEnv("http://127.0.0.1:9"), PR_NUMBER: "" };
  const code = await main({ env, error: (message) => errors.push(message) });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /PR_NUMBER/);
});

test("main explains how to fix a reference that cannot be resolved", async () => {
  await withApi({ body: "color #123", issueStatus: 404 }, async (apiUrl) => {
    const errors = [];
    const code = await main({
      env: apiEnv(apiUrl),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /Could not resolve #123.*404.*backticks/);
  });
});

test("running the script as a process fails on a bad body", async () => {
  await withApi({ body: "Related work: #212" }, async (apiUrl, requests) => {
    const result = await runScript(apiEnv(apiUrl));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/pulls/7", "/repos/o/r/issues/212"]);
  });
});

test("running the script as a process passes on a marked body", async () => {
  await withApi({ body: "Fixes #212" }, async (apiUrl) => {
    assert.equal((await runScript(apiEnv(apiUrl))).code, 0);
  });
});

async function checkBody(body) {
  const directory = await mkdtemp(join(tmpdir(), "pr-body-"));
  try {
    const file = join(directory, "body.md");
    await writeFile(file, body);
    const errors = [];
    const code = await main({
      argv: [file],
      env: {},
      fetchJson: () => assert.fail("must not call the GitHub API"),
      error: (message) => errors.push(message),
    });
    return { code, errors: errors.join("\n") };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("main checks a body file without GitHub API access", async () => {
  const result = await checkBody("Related work: #212");
  assert.equal(result.code, 1);
  assert.match(result.errors, /#212 must use a closing keyword/);
});

test("main passes a marked body file and ignores code references", async () => {
  const body = "Fixes #212\nRefs #3\n`#4`\n\n```md\n#5\n```\n";
  assert.equal((await checkBody(body)).code, 0);
});

test("main treats a PR mention or pull request URL as a non-issue offline", async () => {
  const bodies = [
    "Precedent: PR #303",
    "see pull request #4 and pr: #5",
    "https://github.com/o/r/pull/6",
  ];
  const results = await Promise.all(bodies.map(checkBody));
  assert.deepEqual(
    results.map(({ code }) => code),
    [0, 0, 0]
  );
  const result = await checkBody("PR #303 and issue #304");
  assert.equal(result.code, 1);
  assert.match(result.errors, /#304 must use.*PR/);
  assert.doesNotMatch(result.errors, /#303/);
});

test("main reports an unreadable body file", async () => {
  const errors = [];
  const code = await main({
    argv: ["/nonexistent/pr-body.md"],
    env: {},
    error: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /Could not read \/nonexistent\/pr-body\.md/);
});

test("main prints usage for an option instead of reading it as a file", async () => {
  const errors = [];
  const code = await main({
    argv: ["--help"],
    env: {},
    error: (message) => errors.push(message),
  });
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /Usage: .*<body-file>/);
});

test("running the script with a file argument checks it locally", async () => {
  const result = await runScript({}, ["/nonexistent/pr-body.md"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not read/);
});
