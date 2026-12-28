import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkIssueReferences,
  main,
  parseIssueReferences,
  unmarkedReferenceMessage,
} from "./pr-issue-references.ts";

test("accepts closing keywords and explicit non-closing markers in any case", async () => {
  const body = "FIXES #1\ncloses #2\nResolves #3\nRefs #4\nPART OF #5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ marked }) => marked),
    [true, true, true, true, true],
  );
  assert.deepEqual(await checkIssueReferences(body, async () => false), []);
});

test("ignores references in inline, fenced and indented code", () => {
  const body = "See `#1` and ``#2``.\n\n```md\n#3\n```\n\n    #4\n\n#5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [5],
  );
});

test("ignores cross-repository references and pull request numbers", async () => {
  const body = "See owner/repo#1 and #2";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [2],
  );
  assert.deepEqual(
    await checkIssueReferences(body, async (number) => number === 2),
    [],
  );
});

test("rejects unmarked issue references while allowing no references", async () => {
  assert.deepEqual(
    await checkIssueReferences("Related work: #212", async () => false),
    [212],
  );
  assert.deepEqual(
    await checkIssueReferences("No issue is required.", async () => false),
    [],
  );
});

const numbers = (body: string) =>
  parseIssueReferences(body).map(({ number }) => number);

test("an inline span at the start of a line does not make it indented code", async () => {
  assert.deepEqual(numbers("`a` #4 `b`"), [4]);
  assert.deepEqual(
    await checkIssueReferences("`foo` Related work: #212", async () => false),
    [212],
  );
});

test("indented code needs a blank line before it and no enclosing list", () => {
  assert.deepEqual(numbers("- a\n    - Related #7"), [7]);
  assert.deepEqual(numbers("- a\n\n    continued #8"), [8]);
  assert.deepEqual(numbers("text\n    lazy #9"), [9]);
  assert.deepEqual(
    numbers("#1 start\n\n    code #2\n\n    more #3\n\nend #4"),
    [1, 4],
  );
  assert.deepEqual(numbers("    #5\n\n#6"), [6]);
  assert.deepEqual(numbers("- a\n\nparagraph\n\n    code #10"), []);
});

test("accepts a colon and emphasis around markers", () => {
  const body = "Fixes: #1\n**Fixes** #2\n**Fixes:** #3\nRefs: #4\n_Part of_ #5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ marked }) => marked),
    [true, true, true, true, true],
  );
  assert.deepEqual(
    parseIssueReferences("Related: #6").map(({ marked }) => marked),
    [false],
  );
});

const marks = (body: string) =>
  parseIssueReferences(body).map(({ marked }) => marked);

test("accepts the documented Blocked by line, with or without a colon", async () => {
  assert.deepEqual(marks("Blocked by: #1"), [true]);
  assert.deepEqual(marks("Blocked by #1"), [true]);
  assert.deepEqual(marks("BLOCKED BY: #1\n**Blocked by:** #2"), [true, true]);
  assert.deepEqual(
    await checkIssueReferences("Blocked by: #1, #2.", async () => false),
    [],
  );
});

test("accepts a comma-separated list after Blocked by, however long", () => {
  assert.deepEqual(marks("Blocked by: #1, #2, #3"), [true, true, true]);
  assert.deepEqual(marks("Blocked by #1, #2"), [true, true]);
  assert.deepEqual(
    marks("Blocked by: #505, #535, #536, #539, #1505, #1535, #1536."),
    [true, true, true, true, true, true, true],
  );
});

test("a list continues only after Blocked by and only on its line", () => {
  // GitHub closes only the first issue of `Fixes #1, #2`, so closing keywords
  // take no list; each reference repeats its keyword.
  assert.deepEqual(marks("Fixes #1, #2"), [true, false]);
  assert.deepEqual(marks("Refs #1, #2"), [true, false]);
  assert.deepEqual(marks("Blocked by: #1. See #2"), [true, false]);
  assert.deepEqual(marks("Blocked by: #1,\n#2"), [true, false]);
});

test("names Blocked by as a non-closing marker", () => {
  assert.match(
    unmarkedReferenceMessage(5),
    /closing keyword \(Fixes\/Closes\/Resolves\) or an explicit non-closing marker \(Refs\/Part of\/Blocked by\)/,
  );
});

test("ignores references in HTML comments, including multi-line ones", () => {
  assert.deepEqual(numbers("a <!-- see #9 --> #1"), [1]);
  assert.deepEqual(numbers("<!--\nsee #9\n-->\n#2"), [2]);
});

// Loopback stand-in for the REST API: `/pulls/N` returns the PR's current body,
// `/issues/N` answers the issue lookup with `issueStatus`.
async function withApi(
  {
    body = "",
    pullStatus = 200,
    issueStatus = 200,
  }: { body?: string | null; pullStatus?: number; issueStatus?: number },
  run: (apiUrl: string, requests: (string | undefined)[]) => Promise<unknown>,
) {
  const requests: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const isPull = request.url!.includes("/pulls/");
    response.statusCode = isPull ? pullStatus : issueStatus;
    response.end(JSON.stringify(isPull ? { body } : {}));
  });
  return await listening(server, (apiUrl) => run(apiUrl, requests));
}

async function listening(
  server: Server,
  run: (apiUrl: string) => Promise<unknown>,
) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const apiEnv = (apiUrl: string) => ({
  GITHUB_REPOSITORY: "o/r",
  GITHUB_TOKEN: "t",
  GITHUB_API_URL: apiUrl,
  PR_NUMBER: "7",
});

function runScript(apiUrl: string) {
  return new Promise<{
    code: number | string | null | undefined;
    stderr: string;
  }>((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("./pr-issue-references.ts", import.meta.url))],
      { env: { PATH: process.env.PATH, ...apiEnv(apiUrl) } },
      (error, _stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stderr }),
    );
  });
}

test("main reads the current body from the API and names references that need a marker", async () => {
  await withApi({ body: "Related work: #212" }, async (apiUrl, requests) => {
    const errors: string[] = [];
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
  const calls: unknown[][] = [];
  const code = await main({
    env: apiEnv("https://api.example"),
    fetchJson: async (url, options) => {
      calls.push([
        url,
        (options as { headers: Record<string, string> }).headers.authorization,
      ]);
      return {
        ok: true,
        json: async () => ({ body: "Closes #3" }),
      } as Response;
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
    const errors: string[] = [];
    const code = await main({
      env: apiEnv(apiUrl),
      error: (message) => errors.push(message),
    });
    assert.equal(code, 1);
    assert.match(errors.join("\n"), /Could not read pull request #7.*404/);
  });
});

test("main fails closed without a pull request number", async () => {
  const errors: string[] = [];
  const env = { ...apiEnv("http://127.0.0.1:9"), PR_NUMBER: "" };
  const code = await main({ env, error: (message) => errors.push(message) });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /PR_NUMBER/);
});

test("main explains how to fix a reference that cannot be resolved", async () => {
  await withApi({ body: "color #123", issueStatus: 404 }, async (apiUrl) => {
    const errors: string[] = [];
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
    const result = await runScript(apiUrl);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /#212 must use a closing keyword/);
    assert.deepEqual(requests, ["/repos/o/r/pulls/7", "/repos/o/r/issues/212"]);
  });
});

test("running the script as a process passes on a marked body", async () => {
  await withApi({ body: "Fixes #212" }, async (apiUrl) => {
    assert.equal((await runScript(apiUrl)).code, 0);
  });
});

test("looks up each referenced issue once", async () => {
  const lookups: number[] = [];
  const invalid = await checkIssueReferences(
    "see #5, then #6 and #5",
    async (number) => {
      lookups.push(number);
      return number === 6;
    },
  );
  assert.deepEqual(lookups, [5, 6]);
  assert.deepEqual(invalid, [5, 5]);
});

async function failedCheck(options: Parameters<typeof main>[0]) {
  const errors: string[] = [];
  const code = await main({
    env: apiEnv("https://api.example"),
    ...options,
    error: (message) => errors.push(message),
  });
  return { code, message: errors.join("\n") };
}

test("main fails closed and names the request when the fetch rejects", async () => {
  const { code, message } = await failedCheck({
    fetchJson: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.equal(code, 1);
  assert.equal(message, "GitHub request for pulls/7 failed: fetch failed");
});

test("main fails closed on a 5xx for the pull request", async () => {
  await withApi({ pullStatus: 502 }, async (apiUrl) => {
    const { code, message } = await failedCheck({ env: apiEnv(apiUrl) });
    assert.equal(code, 1);
    assert.equal(
      message,
      "Could not read pull request #7: GitHub returned 502.",
    );
  });
});

test("main fails closed on a 5xx for an issue, without the backticks hint", async () => {
  await withApi({ body: "see #123", issueStatus: 503 }, async (apiUrl) => {
    const { code, message } = await failedCheck({ env: apiEnv(apiUrl) });
    assert.equal(code, 1);
    assert.equal(message, "Could not resolve #123: GitHub returned 503.");
  });
});

const rateLimits: [string, number, Record<string, string>][] = [
  ["a 429", 429, {}],
  ["a 403 with no quota left", 403, { "x-ratelimit-remaining": "0" }],
  ["a 403 with retry-after", 403, { "retry-after": "60" }],
];

for (const [name, status, headers] of rateLimits) {
  for (const token of ["t", ""]) {
    test(`${name} is reported as a rate limit (token ${token ? "set" : "unset"})`, async () => {
      const { code, message } = await failedCheck({
        argv: ["--body-file", "draft.md"],
        env: { GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: token },
        readFile: () => "see #123",
        fetchJson: async () => new Response(null, { status, headers }),
      });
      assert.equal(code, 1);
      assert.match(message, new RegExp(`GitHub returned ${status}`));
      assert.match(message, /rate limit/);
      assert.doesNotMatch(message, /backticks|GITHUB_TOKEN is unset/);
    });
  }
}

test("a 403 that is not a rate limit shows no backticks hint", async () => {
  await withApi({ body: "see #123", issueStatus: 403 }, async (apiUrl) => {
    const { message } = await failedCheck({ env: apiEnv(apiUrl) });
    assert.equal(message, "Could not resolve #123: GitHub returned 403.");
  });
});

test("main gives up on a request that gets no response", async () => {
  await listening(
    createServer(() => {}),
    async (apiUrl) => {
      const { code, message } = await failedCheck({
        env: apiEnv(apiUrl),
        timeoutMs: 50,
      });
      assert.equal(code, 1);
      assert.match(message, /GitHub request for pulls\/7 failed: .*timeout/);
    },
  );
});
