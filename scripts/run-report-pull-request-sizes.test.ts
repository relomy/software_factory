import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchPullRequestSizes } from "./run-report.ts";

const file = (path: string, additions: number, deletions = 0) => ({
  path,
  additions,
  deletions,
});

const filesPage = (
  nodes: ReturnType<typeof file>[],
  endCursor: string | null = null,
) => ({
  pullRequest: {
    files: {
      pageInfo: { hasNextPage: endCursor !== null, endCursor },
      nodes,
    },
  },
});

const queryOf = (args: string[]) =>
  args.find((arg) => arg.startsWith("query=")) ?? "";

const pullRequests = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    repository: "o/r",
    number: index + 1,
  }));

test("pull request sizes are read in batches and pages, leaving out generated files", () => {
  const queries: string[] = [];
  const sizes = fetchPullRequestSizes(pullRequests(41), (args) => {
    const query = queryOf(args);
    queries.push(query);
    const data: Record<string, unknown> = {};
    for (const [, alias, number] of query.matchAll(
      /(p\d+): repository\(owner: "o", name: "r"\) \{ pullRequest\(number: (\d+)\)/gu,
    )) {
      if (alias === undefined) continue;
      if (number !== "1") data[alias] = filesPage([file("a.ts", 2, 1)]);
      else if (query.includes('after: "next"'))
        data[alias] = filesPage([file("src/blocked.ts", 7)]);
      else
        data[alias] = filesPage(
          [
            file("src/a.ts", 10, 5),
            file("package-lock.json", 100),
            file("pnpm-lock.yaml", 100),
            file("uv.lock", 100),
            file("data/config.json", 100),
            file("src/__snapshots__/a.ts.snap", 100),
            file("tests/fixtures/big.txt", 100),
            file("tests/fixture/a.txt", 100),
            file("go.sum", 100),
            file("bun.lockb", 100),
            file("gradle.lockfile", 100),
          ],
          "next",
        );
    }
    return JSON.stringify({ data });
  });
  // 40 in the first batch, the 41st with the first one's next page in the second.
  assert.equal(queries.length, 2);
  assert.equal(sizes.get("https://github.com/o/r/pull/1"), 22);
  assert.equal(sizes.get("https://github.com/o/r/pull/41"), 3);
  assert.equal(sizes.size, 41);
});

test("a pull request whose size cannot be read is left out, and the others are kept", () => {
  const warnings: string[] = [];
  const failure = (stdout: string) =>
    Object.assign(new Error("Command failed: gh api graphql -f query=…"), {
      stderr: "gh: Could not resolve to a PullRequest\n",
      stdout,
    });
  // gh exits non-zero with the partial data on stdout when one of the aliases fails.
  const partial = fetchPullRequestSizes(
    [...pullRequests(2), { repository: 'o/r"){x', number: 3 }],
    (args) => {
      assert.doesNotMatch(queryOf(args), /number: 3/u);
      throw failure(
        JSON.stringify({
          data: {
            p0: filesPage([file("a.ts", 1)]),
            p1: { pullRequest: null },
          },
          errors: [{ message: "Could not resolve to a PullRequest" }],
        }),
      );
    },
    (message) => warnings.push(message),
  );
  assert.deepEqual([...partial], [["https://github.com/o/r/pull/1", 1]]);
  const none = fetchPullRequestSizes(
    pullRequests(1),
    () => {
      throw failure("");
    },
    (message) => warnings.push(message),
  );
  assert.equal(none.size, 0);
  // A failed call says why once, without the query, and each call names what it left out.
  assert.deepEqual(warnings, [
    "gh: Could not resolve to a PullRequest",
    "Pull request size not recorded: https://github.com/o/r/pull/2",
    "gh: Could not resolve to a PullRequest",
    "Pull request size not recorded: https://github.com/o/r/pull/1",
  ]);
});
