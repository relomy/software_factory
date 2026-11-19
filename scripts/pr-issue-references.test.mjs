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

async function withApi(status, run) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.statusCode = status;
    response.end(JSON.stringify({}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runScript(body, apiUrl) {
  const directory = await mkdtemp(join(tmpdir(), "pr-refs-"));
  try {
    const eventPath = join(directory, "event.json");
    await writeFile(eventPath, JSON.stringify({ pull_request: { body } }));
    return await new Promise((resolve) => {
      execFile(
        process.execPath,
        [fileURLToPath(new URL("./pr-issue-references.mjs", import.meta.url))],
        {
          env: {
            PATH: process.env.PATH,
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REPOSITORY: "o/r",
            GITHUB_TOKEN: "t",
            GITHUB_API_URL: apiUrl,
          },
        },
        (error, _stdout, stderr) =>
          resolve({ code: error ? error.code : 0, stderr })
      );
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("main returns 1 and names the references that need a marker", async () => {
  await withApi(200, async (apiUrl) => {
    const errors = [];
    const code = await main({
      env: {
        GITHUB_REPOSITORY: "o/r",
        GITHUB_TOKEN: "t",
        GITHUB_API_URL: apiUrl,
      },
      readEvent: async () => ({ pull_request: { body: "Related work: #212" } }),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /#212 must use a closing keyword/);
  });
});

test("main explains how to fix a reference that cannot be resolved", async () => {
  await withApi(404, async (apiUrl) => {
    const errors = [];
    const code = await main({
      env: { GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: "o/r" },
      readEvent: async () => ({ pull_request: { body: "color #123" } }),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /Could not resolve #123.*404.*backticks/);
  });
});

test("running the script as a process fails on a bad body", async () => {
  await withApi(200, async (apiUrl, requests) => {
    const result = await runScript("Related work: #212", apiUrl);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/issues/212"]);
  });
});

test("running the script as a process passes on a marked body", async () => {
  const result = await runScript("Fixes #212", "http://127.0.0.1:9");
  assert.equal(result.code, 0);
});
