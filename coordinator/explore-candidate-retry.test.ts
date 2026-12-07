// Retrying candidate filing at the Explore CLI seam: `explore publish` files what a run left unfiled, never what is
// already filed, and the run record says which issue holds each candidate.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import {
  CANDIDATE,
  requestFixture,
  REVIEW,
  REVIEW_FOOTER,
  SECOND,
} from "./explore-candidate-fixtures.ts";
import type { ExploreFixture, FiledIssue } from "./explore-fixtures.ts";
import { publishArgs } from "./explore-publish-fixtures.ts";

// Makes the filing of the second candidate fail until the returned function restores it.
function refuseSecond(f: ExploreFixture) {
  const createIssue = f.github.createIssue;
  f.github.createIssue = async (issue: FiledIssue) => {
    if (issue.title === SECOND.title) throw new Error("HTTP status 502");
    return createIssue(issue);
  };
  return () => {
    f.github.createIssue = createIssue;
  };
}

const retry = async (f: ExploreFixture) =>
  main(publishArgs(f, await f.saved()), f.dependencies);

test("a retry after a partial failure files only the candidate that is missing", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  assert.equal(await main(f.args, f.dependencies), 1);
  restore();
  assert.equal(await retry(f), 0);
  assert.deepEqual(
    f.filed.map((issue) => issue.title),
    [CANDIDATE.title, SECOND.title]
  );
  assert.deepEqual(f.writes, ["comment", "issue", "issue"]);
});

// Makes GitHub create the second candidate's issue while its response is lost.
function loseSecondResponse(f: ExploreFixture) {
  const createIssue = f.github.createIssue;
  f.github.createIssue = async (issue: FiledIssue) => {
    const created = await createIssue(issue);
    if (issue.title === SECOND.title) throw new Error("socket hang up");
    return created;
  };
  return () => {
    f.github.createIssue = createIssue;
  };
}

test("a retry finds a candidate by its footer and title when its filing was never confirmed", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = loseSecondResponse(f);
  assert.equal(await main(f.args, f.dependencies), 1);
  restore();
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue"]);
  assert.deepEqual((await f.saved()).candidateIssues, [
    { title: CANDIDATE.title, number: 10 },
    { title: SECOND.title, number: 11 },
  ]);
});

test("a retry whose filing fails again keeps the report published and says what is left to do", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  refuseSecond(f);
  assert.equal(await main(f.args, f.dependencies), 1);
  const first = await f.saved();
  assert.equal(await retry(f), 1);
  const saved = await f.saved();
  assert.equal(saved.publication.status, "published");
  assert.deepEqual(saved.candidateIssues, [
    { title: CANDIDATE.title, number: 10 },
    { title: SECOND.title, number: null },
  ]);
  for (const record of [first, saved])
    assert.equal(
      record.candidateFilingError,
      `The report is published on issue #9, which stays open, but 1 of 2 candidates is not filed: "${SECOND.title}" (HTTP status 502). Remaining step: run \`explore publish --issue 9 --run-id ${record.runId}\` with the same --repo and --state-dir.`
    );
});

test("the filing failure is cleared once a retry files the rest", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  const logged = t.mock.method(console, "error", () => {});
  assert.equal(await retry(f), 0);
  assert.equal((await f.saved()).candidateFilingError, undefined);
  assert.equal(logged.mock.callCount(), 0);
});

test("a filing failure is reported on stderr", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  refuseSecond(f);
  const logged = t.mock.method(console, "error", () => {});
  await main(f.args, f.dependencies);
  const { candidateFilingError } = await f.saved();
  assert.ok(
    logged.mock.calls.some(
      (call) => call.arguments[0] === candidateFilingError
    ),
    "the explanation was not printed"
  );
});

test("a retry under another writer files nothing and says why", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  f.github.identity = { mode: "gh-fallback", login: "someone-else" };
  assert.equal(await retry(f), 1);
  assert.equal(f.filed.length, 1);
  assert.match(
    (await f.saved()).candidateFilingError!,
    /writer identity changed \(saved gh-fallback operator, current gh-fallback someone-else\)/u
  );
});

// Runs a review whose overall deadline expires while GitHub never answers `stuck`, then lets the operator confirm
// that the processes stopped, which a publication retry requires.
async function expiredWhile(
  t: TestContext,
  stuck: (f: ExploreFixture, entered: () => void) => void
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { createComment, createIssue } = f.github;
  stuck(f, () => entered());
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  t.mock.timers.reset();
  Object.assign(f.github, { createComment, createIssue });
  const { runId } = await f.saved();
  const path = join(f.args[2]!, "state", `${runId}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as object;
  await writeFile(path, JSON.stringify({ ...record, cleanupError: undefined }));
  await rm(join(f.args[2]!, "state", "active-task.lock"), { recursive: true });
  return f;
}

test("a deadline that cuts off the report publication leaves a retry nothing to file", async (t) => {
  const f = await expiredWhile(t, ({ github }, entered) => {
    github.createComment = async () => {
      entered();
      return new Promise(() => {});
    };
  });
  assert.equal(await retry(f), 1);
  assert.equal((await f.saved()).publication.status, "published");
  assert.deepEqual(f.filed, []);
});

test("a retry completes the filing that a deadline cut off", async (t) => {
  const f = await expiredWhile(t, ({ github }, entered) => {
    const { createIssue } = github;
    github.createIssue = async (issue) => {
      if (issue.title !== SECOND.title) return createIssue(issue);
      entered();
      return new Promise(() => {});
    };
  });
  assert.equal((await f.saved()).terminationReason, "deadline");
  assert.match(
    (await f.saved()).candidateFilingError!,
    /Before publishing, verify the previous execution and all its children stopped, then clear `cleanupError` from the saved record and remove `active-task\.lock` \(docs\/coordinator\/issue-activity\.md#stranded-lock\)/u
  );
  // The investigation ended normally, but the run did not.
  assert.equal(await retry(f), 1);
  assert.deepEqual(
    f.filed.map((issue) => issue.title),
    [CANDIDATE.title, SECOND.title]
  );
  assert.equal((await f.saved()).candidateFilingError, undefined);
});

test("status shows the candidate issue numbers and what is left to file", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  refuseSecond(f);
  await main(f.args, f.dependencies);
  const { runId, candidateFilingError } = await f.saved();
  const output = t.mock.method(console, "log", () => {});
  const status = async (...flags: string[]) => {
    output.mock.resetCalls();
    await main(
      [
        "status",
        "--state-dir",
        join(f.args[2]!, "state"),
        "--task-id",
        runId,
        ...flags,
      ],
      f.dependencies
    );
    return output.mock.calls
      .map((call) => String(call.arguments[0]))
      .join("\n");
  };
  const [task] = (
    JSON.parse(await status("--json")) as {
      tasks: { saved: Record<string, unknown> }[];
    }
  ).tasks;
  assert.deepEqual(task!.saved.candidateIssues, [
    { title: CANDIDATE.title, number: 10 },
    { title: SECOND.title, number: null },
  ]);
  assert.equal(task!.saved.candidateFilingError, candidateFilingError);
  const printed = await status();
  assert.ok(
    printed.includes(
      `Candidate issues: #10 "${CANDIDATE.title}", not filed "${SECOND.title}"`
    ),
    printed
  );
  assert.ok(printed.includes(candidateFilingError!), printed);
});

test("a retry after every candidate was filed creates no issue", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue"]);
});

test("a retry of an unpublished report publishes it, then files its candidates", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const { createComment } = f.github;
  f.github.createComment = async () => {
    throw new Error("HTTP status 502");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  f.github.createComment = createComment;
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue"]);
});

test("only an issue with the candidate's title and this run's footer counts as filed", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  const { runId } = await f.saved();
  const footer = `Proposed by Explore run ${runId} from architecture review #9`;
  f.github.listIssuesCreatedBy = async () => [
    { number: 3, title: SECOND.title, body: "Proposed by Explore run x" },
    { number: 4, title: SECOND.title, body: `Quoting: ${footer}` },
    { number: 5, title: "Another title", body: footer },
    { number: 6, title: SECOND.title, body: null },
  ];
  assert.equal(await retry(f), 0);
  assert.equal(f.filed.length, 2);
});

test("an issue edited on GitHub after filing still counts as filed", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = loseSecondResponse(f);
  await main(f.args, f.dependencies);
  restore();
  const { listIssuesCreatedBy } = f.github;
  // GitHub's web editor saves CRLF line ends, and the operator may add notes below the footer.
  f.github.listIssuesCreatedBy = async (login) => {
    const listed = (await listIssuesCreatedBy(login)) as { body: string }[];
    for (const issue of listed)
      issue.body = `${issue.body.replaceAll("\n", "\r\n")}\r\n\r\nNotes`;
    return listed;
  };
  assert.equal(await retry(f), 0);
  assert.equal(f.filed.length, 2);
});

test("two candidates with one title are filed as two issues", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, {
    ...REVIEW,
    candidates: [CANDIDATE, CANDIDATE],
  });
  const { createIssue } = f.github;
  let calls = 0;
  f.github.createIssue = async (issue) => {
    calls += 1;
    if (calls === 2) throw new Error("HTTP status 502");
    return createIssue(issue);
  };
  await main(f.args, f.dependencies);
  assert.equal(await retry(f), 0);
  assert.deepEqual((await f.saved()).candidateIssues, [
    { title: CANDIDATE.title, number: 10 },
    { title: CANDIDATE.title, number: 11 },
  ]);
});
