// The onboarding command's forwarder workflow in fix mode: the operator's gh commits the canonical template to a
// branch, and the App opens the pull request, over the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoWrites,
  forgetCalls,
  FORWARDER_PATH,
  repository,
  served,
  TEMPLATE,
  writeDispatchToken,
} from "./onboard-fixture.ts";
import { HEAD } from "./onboard-forwarder-fixture.ts";
import { onboard, reportPasses } from "./onboard.ts";

const BRANCH = "factory/onboard-forwarder";
const STALE = TEMPLATE.replace("  pull_request_target:\n", "  pull_request:\n");

type Fixture = Awaited<ReturnType<typeof served>>;

const forwarderPiece = (report: Awaited<ReturnType<typeof onboard>>) =>
  report.pieces.find(({ piece }) => piece === "forwarder-workflow");

// The gh writes, as method, path and JSON body.
function writes({ gh }: Fixture) {
  return gh.calls
    .filter(({ args }) => args[0] === "api" && args.includes("--method"))
    .map(({ args, env, input }) => ({
      method: args[args.indexOf("--method") + 1],
      path: args.find((arg) => arg.startsWith("repos/")),
      body: JSON.parse(input ?? "{}") as Record<string, string>,
      appToken: env?.GH_TOKEN,
    }));
}

// No gh call made with an App token touches a file or a ref, and no minted token may write workflows or contents.
function assertAppNeverWritesWorkflows(fixture: Fixture) {
  for (const { args, env } of fixture.gh.calls)
    if (env?.GH_TOKEN)
      assert.ok(
        !/\/contents\/|\/git\//u.test(args.join(" ")),
        `App write: ${args.join(" ")}`,
      );
  for (const { body } of fixture.app.requests) {
    assert.equal(body?.permissions?.workflows, undefined);
    assert.notEqual(body?.permissions?.contents, "write");
  }
  assert.deepEqual(fixture.app.violations, []);
}

test("fix commits the template to a branch with the operator's gh, and the App opens the pull request", async (t) => {
  const fixture = await served(t, { forwarder: undefined });

  const report = await onboard(repository, "fix", fixture);

  const piece = forwarderPiece(report);
  assert.equal(piece?.status, "fixed");
  assert.match(
    piece?.detail ?? "",
    /opened https:\/\/github\.com\/relomy\/served\/pull\/10/u,
  );
  assert.equal(reportPasses(report), true);
  const [ref, commit, pull, ...rest] = writes(fixture);
  assert.deepEqual(rest, []);
  assert.deepEqual(ref, {
    method: "POST",
    path: `repos/${repository}/git/refs`,
    body: { ref: `refs/heads/${BRANCH}`, sha: "c0ffee1234567890" },
    appToken: undefined,
  });
  assert.equal(commit?.method, "PUT");
  assert.equal(commit?.path, `repos/${repository}/contents/${FORWARDER_PATH}`);
  assert.equal(commit?.appToken, undefined, "the operator's gh commits");
  assert.equal(commit?.body.branch, BRANCH);
  assert.equal(
    Buffer.from(commit?.body.content ?? "", "base64").toString("utf8"),
    TEMPLATE,
    "the commit holds the canonical template",
  );
  assert.ok(
    !("author" in (commit?.body ?? {})) &&
      !("committer" in (commit?.body ?? {})),
    "GitHub makes the operator author and committer",
  );
  assert.equal(pull?.method, "POST");
  assert.equal(pull?.path, `repos/${repository}/pulls`);
  assert.equal(pull?.body.head, BRANCH);
  assert.equal(pull?.body.base, "main");
  assert.equal(commit?.body.message, "ci: add the factory dispatch forwarder");
  assert.equal(pull?.body.title, "ci: add the factory dispatch forwarder");
  assert.match(pull?.body.body ?? "", /^Adds `\.github\/workflows\//u);
  assert.ok(
    fixture.app.tokens.includes(pull?.appToken ?? ""),
    "the App opens the pull request, its token only in gh's env",
  );
  assert.ok(
    fixture.app.requests.some(
      ({ body }) =>
        JSON.stringify(body?.permissions) ===
        JSON.stringify({ contents: "read", pull_requests: "write" }),
    ),
    // Without contents read, GitHub refuses a private repository's pull request: "not all refs are readable".
    "the App token that opens the pull request may read contents and write pull requests only",
  );
  assertAppNeverWritesWorkflows(fixture);
});

test("fix replaces a stale forwarder on the branch, naming the blob it replaces", async (t) => {
  const fixture = await served(t, { forwarder: STALE });
  // Replacing a differing forwarder re-sets the secret, so fix reads the token file first.
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(forwarderPiece(report)?.status, "fixed");
  assert.equal(fixture.forwarder.files.get(BRANCH), TEMPLATE);
  const commit = writes(fixture).find(({ method }) => method === "PUT");
  const pull = writes(fixture).find(({ path }) => path?.endsWith("/pulls"));
  const title =
    "ci: update the factory dispatch forwarder to the current template";
  assert.equal(commit?.body.message, title);
  assert.equal(pull?.body.title, title);
  assert.match(
    pull?.body.body ?? "",
    /^Replaces the existing `\.github\/workflows\/factory-dispatch\.yml` with relomy\/software_factory's current template/u,
  );
  assert.match(
    pull?.body.body ?? "",
    /FACTORY_DISPATCH_TOKEN.*\(relomy\/software_factory#935\).*merge promptly/su,
  );
  assertAppNeverWritesWorkflows(fixture);
});

test("a second fix run makes no writes while the onboarding pull request is open", async (t) => {
  const fixture = await served(t, { forwarder: undefined });
  await onboard(repository, "fix", fixture);
  forgetCalls(fixture);

  const second = await onboard(repository, "fix", fixture);

  const piece = forwarderPiece(second);
  assert.equal(piece?.status, "missing");
  assert.match(piece?.detail ?? "", /onboarding pull request #10 is open/u);
  assertNoWrites(fixture);
});

// The gh calls that write, as method, path and JSON body, in call order; a body may hold arrays and booleans.
function gitWrites({ gh }: Fixture) {
  return gh.calls
    .filter(({ args }) => args.includes("--method"))
    .map(({ args, input }) => ({
      method: args[args.indexOf("--method") + 1] ?? "",
      path: args.find((arg) => arg.startsWith("repos/")) ?? "",
      body: JSON.parse(input ?? "{}") as Record<string, unknown>,
    }));
}

// A leftover branch the default branch has moved past: the catch-up commit has both histories as parents, the tree of
// the default branch's head with the template at the forwarder path, and the branch moves forward, never by force.
function assertCaughtUp(fixture: Fixture, before: string | undefined) {
  const calls = gitWrites(fixture);
  const headCommit = fixture.forwarder.commits.get(HEAD);
  const tip = fixture.forwarder.refs.get(BRANCH) ?? "";
  const tipCommit = fixture.forwarder.commits.get(tip);
  const title = "ci: add the factory dispatch forwarder";
  const at = (method: string, suffix: string) =>
    calls.find((call) => call.method === method && call.path.endsWith(suffix));

  assert.deepEqual(
    at("POST", "/git/trees")?.body,
    {
      base_tree: headCommit?.tree,
      tree: [
        {
          path: FORWARDER_PATH,
          mode: "100644",
          type: "blob",
          content: TEMPLATE,
        },
      ],
    },
    "the tree of the default branch's head, with the template at the forwarder path",
  );
  assert.deepEqual(
    at("POST", "/git/commits")?.body,
    {
      message: title,
      tree: tipCommit?.tree,
      parents: [before, HEAD],
    },
    "both histories are parents, and no author or committer is sent",
  );
  assert.deepEqual(
    at("PATCH", `/git/refs/heads/${BRANCH}`)?.body,
    { sha: tip, force: false },
    "the ref moves forward without force",
  );
  assert.deepEqual(
    fixture.forwarder.trees.get(tipCommit?.tree ?? ""),
    new Map<string, string>([
      ...(fixture.forwarder.trees.get(headCommit?.tree ?? "") ?? new Map()),
      [FORWARDER_PATH, TEMPLATE],
    ]),
    "the pull request's diff is the forwarder change alone",
  );
  assert.equal(
    calls.some(({ method }) => method === "PUT"),
    false,
    "no contents commit to the branch",
  );
  assert.deepEqual(
    fixture.forwarder.pulls.map(({ head }) => head),
    [BRANCH],
  );
  assertAppNeverWritesWorkflows(fixture);
}

test("a leftover onboarding branch behind the default branch, holding an older forwarder, is caught up and not forced", async (t) => {
  const fixture = await served(t, {
    forwarder: undefined,
    branches: { [BRANCH]: STALE },
  });
  const before = fixture.forwarder.refs.get(BRANCH);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(forwarderPiece(report)?.status, "fixed");
  assertCaughtUp(fixture, before);
});

test("a leftover onboarding branch behind the default branch that holds the template is caught up too", async (t) => {
  const fixture = await served(t, {
    forwarder: undefined,
    branches: { [BRANCH]: TEMPLATE },
  });
  const before = fixture.forwarder.refs.get(BRANCH);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(forwarderPiece(report)?.status, "fixed");
  assertCaughtUp(fixture, before);
});

// A branch that already contains the assessed commit: today's behaviour, with no Git data call.
for (const { name, forwarder, puts } of [
  { name: "holding the template", forwarder: TEMPLATE, puts: 0 },
  { name: "without it", forwarder: undefined, puts: 1 },
]) {
  test(`fix uses an onboarding branch that contains the assessed commit, ${name}, without Git data calls`, async (t) => {
    const fixture = await served(t, {
      forwarder: undefined,
      aheadBranches: { [BRANCH]: forwarder },
    });

    const report = await onboard(repository, "fix", fixture);

    assert.equal(forwarderPiece(report)?.status, "fixed");
    const calls = gitWrites(fixture);
    assert.equal(calls.filter(({ method }) => method === "PUT").length, puts);
    assert.deepEqual(
      calls.filter(
        ({ method, path }) =>
          method === "PATCH" || /\/git\/(trees|commits)$/u.test(path),
      ),
      [],
    );
    assert.deepEqual(
      fixture.forwarder.pulls.map(({ head }) => head),
      [BRANCH],
    );
    assertAppNeverWritesWorkflows(fixture);
  });
}

// Each new call GitHub may refuse: the piece is blocked, no pull request opens, and the branch keeps its tip.
for (const refused of [
  "compare/",
  "git/ref/heads/",
  "git/commits/c0ffee",
  "--method POST repos/relomy/served/git/trees",
  "--method POST repos/relomy/served/git/commits",
  "--method PATCH repos/relomy/served/git/refs",
]) {
  test(`fix blocks the forwarder and opens no pull request when GitHub refuses ${refused}`, async (t) => {
    const fixture = await served(t, {
      forwarder: undefined,
      branches: { [BRANCH]: STALE },
      fail: [refused],
    });
    const before = fixture.forwarder.refs.get(BRANCH);

    const report = await onboard(repository, "fix", fixture);

    const piece = forwarderPiece(report);
    assert.equal(piece?.status, "blocked");
    assert.match(piece?.detail ?? "", /HTTP 403/u);
    assert.equal(reportPasses(report), false);
    assert.deepEqual(fixture.forwarder.pulls, []);
    assert.equal(fixture.forwarder.refs.get(BRANCH), before);
  });
}

test("a refused forwarder commit blocks the piece and opens no pull request", async (t) => {
  const fixture = await served(t, {
    forwarder: undefined,
    fail: ["--method PUT"],
  });

  const report = await onboard(repository, "fix", fixture);

  const piece = forwarderPiece(report);
  assert.equal(piece?.status, "blocked");
  assert.match(piece?.detail ?? "", /HTTP 403/u);
  assert.match(piece?.hint ?? "", /gh auth refresh -s workflow/u);
  assert.equal(reportPasses(report), false);
  assert.deepEqual(fixture.forwarder.pulls, []);
});

test("a refused pull request blocks the piece and names the pushed branch", async (t) => {
  const fixture = await served(t, {
    forwarder: undefined,
    fail: ["--method POST repos/relomy/served/pulls"],
  });

  const report = await onboard(repository, "fix", fixture);

  const piece = forwarderPiece(report);
  assert.equal(piece?.status, "blocked");
  assert.match(piece?.detail ?? "", new RegExp(`pushed ${BRANCH}`, "u"));
  assert.match(piece?.hint ?? "", /run the command again/u);
});
