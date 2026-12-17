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

for (const { name, branch, commits } of [
  { name: "holding the template", branch: TEMPLATE, commits: 0 },
  { name: "without it", branch: STALE, commits: 1 },
]) {
  test(`fix reuses an onboarding branch an earlier run left ${name}, and opens the pull request`, async (t) => {
    const fixture = await served(t, {
      forwarder: undefined,
      branches: { [BRANCH]: branch },
    });

    const report = await onboard(repository, "fix", fixture);

    assert.equal(forwarderPiece(report)?.status, "fixed");
    assert.equal(
      writes(fixture).filter(({ method }) => method === "PUT").length,
      commits,
    );
    assert.equal(fixture.forwarder.files.get(BRANCH), TEMPLATE);
    assert.deepEqual(
      fixture.forwarder.pulls.map(({ head }) => head),
      [BRANCH],
    );
    assertAppNeverWritesWorkflows(fixture);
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
