// A served repository is one the App is installed on whose default branch holds a valid `.factory.json` (ADR 0015).
// The receiver's existing App mint and config read are the gate: a request for any other repository is refused
// before any GitHub write, and the workflow step fails with a one-line reason in its summary.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  forwardedRequest as request,
  results,
  validFactoryJson,
} from "./forwarded-app-request-fixture.ts";
import { runForwardedRequestStep } from "./forwarded-request.ts";
import { git } from "./test-support/scratch-git-repo.ts";

const writes = (calls: string[]) =>
  calls.filter((call) => !call.startsWith("GET ") && call !== "prepare");

test("a request for a repository the App is not installed on is refused before any GitHub call", async (t) => {
  const { app, run, calls } = await request(t, {
    options: { installedOn: ["relomy/other"] },
  });
  await assert.rejects(
    run,
    (error: Error) =>
      error.message === `${app.slug} is not installed on ${results}`,
  );
  assert.deepEqual(calls, []);
  // The installation lookup only: no token is exchanged.
  assert.deepEqual(
    app.requests.map(({ method, path }) => `${method} ${path}`),
    [`GET /repos/${results}/installation`],
  );
});

for (const [kind, factoryJson, problem] of [
  ["a missing", undefined, "file is missing"],
  ["an invalid", "{", "not valid JSON"],
  ["a checks-less", JSON.stringify({ setup: ["npm ci"] }), '"checks" must'],
] as const)
  test(`a request for a repository with ${kind} .factory.json is refused before any GitHub write`, async (t) => {
    const { run, calls, upstream } = await request(t, {
      origin: null,
      upstream: { factoryJson },
    });
    assert.ok(upstream);
    const sha = git(upstream, "rev-parse", "--short=7", "main");
    await assert.rejects(run, (error: Error) => {
      assert.ok(
        error.message.startsWith(
          `${results} has no valid .factory.json at ${sha}: ${problem}`,
        ),
        error.message,
      );
      assert.doesNotMatch(error.message, /\n/u);
      return true;
    });
    assert.ok(calls.includes("prepare"));
    assert.deepEqual(writes(calls), []);
  });

test("a first request clones the served repository and validates its config; a later one fast-forwards it", async (t) => {
  const { run, calls, checkout, upstream, endpoint } = await request(t, {
    origin: null,
    upstream: { factoryJson: validFactoryJson },
  });
  assert.ok(upstream);
  assert.equal(await run(), true);
  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
  assert.deepEqual(writes(calls), [`DELETE ${endpoint}/labels/agent:explore`]);
  git(upstream, "commit", "--allow-empty", "-qm", "later");
  assert.equal(await run(), true);
  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
});

for (const repository of [
  "relomy",
  "relomy/dk_results/extra",
  "../dk_results",
  "relomy/..",
  "relomy/.",
  "-relomy/dk_results",
  "relomy/dk results",
  "relomy/dk_results\nx",
])
  test(`a malformed repository ${JSON.stringify(repository)} is refused before any checkout or GitHub call`, async (t) => {
    const { app, run, calls, home } = await request(t, {
      repository,
      origin: null,
    });
    await assert.rejects(run, /Unsupported forwarded factory request/u);
    assert.deepEqual(calls, []);
    assert.deepEqual(app.requests, []);
    assert.ok(!existsSync(join(home, ".local")));
  });

for (const operation of ["abandon", "refresh"])
  test(`an unknown operation ${JSON.stringify(operation)} is refused before any checkout or GitHub call`, async (t) => {
    const { app, run, calls, home } = await request(t, {
      operation,
      origin: null,
    });
    await assert.rejects(run, /Unsupported forwarded factory request/u);
    assert.deepEqual([calls, app.requests], [[], []]);
    assert.ok(!existsSync(join(home, ".local")));
  });

test("the workflow step fails a refused request with its one-line reason in the step summary and no outputs", async (t) => {
  const { app, step, outputFile, summaryFile, calls } = await request(t, {
    options: { installedOn: [] },
  });
  assert.equal(await step(), `${app.slug} is not installed on ${results}`);
  assert.equal(
    readFileSync(summaryFile, "utf8"),
    `The forwarded request was refused: ${app.slug} is not installed on ${results}\n`,
  );
  assert.ok(!existsSync(outputFile));
  assert.deepEqual(calls, []);
  const summary = readFileSync(summaryFile, "utf8");
  for (const secret of [app.keyPem, ...app.jwts, ...app.tokens])
    assert.ok(!summary.includes(secret));
});

test("the workflow step puts a refusal whose message spans several lines on one line in the step summary", async (t) => {
  const { home, outputFile, summaryFile } = await request(t, { origin: null });
  const refusal = await runForwardedRequestStep(
    {
      NUMBER: "5",
      LABEL_EVENT_ID: "41",
      TARGET_REPO: results,
      OPERATION: "explore",
      HOME: home,
      FORWARDED_APP_KEY_FILE: "/absolute/key.pem",
      FORWARDED_APP_CLIENT_ID: "client",
      FORWARDED_APP_SLUG: "app",
      FACTORY_CODEX_HOME: home,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    },
    () =>
      Promise.reject(new Error("first line\n  second line\r\nthird line\n")),
  );
  assert.equal(refusal, "first line second line third line");
  assert.equal(
    readFileSync(summaryFile, "utf8"),
    "The forwarded request was refused: first line second line third line\n",
  );
});

test("the workflow step outputs the consumed request, its label event ID and the standard checkout for the coordinator", async (t) => {
  const { step, outputFile, summaryFile, checkout } = await request(t);
  assert.equal(await step(), undefined);
  assert.equal(
    readFileSync(outputFile, "utf8"),
    `consumed=true\ncheckout=${checkout}\nlabel_event_id=41\n`,
  );
  assert.ok(!existsSync(summaryFile));
});

test("the workflow step outputs the ID of the label event it consumed when the forwarder omits it", async (t) => {
  const { step, outputFile, checkout } = await request(t);
  assert.equal(await step({ LABEL_EVENT_ID: "" }), undefined);
  assert.equal(
    readFileSync(outputFile, "utf8"),
    `consumed=true\ncheckout=${checkout}\nlabel_event_id=41\n`,
  );
});

test("the workflow step writes no label event ID for a request that is not consumed", async (t) => {
  const { step, outputFile } = await request(t, { actor: "another-actor" });
  assert.equal(await step({ LABEL_EVENT_ID: "" }), undefined);
  assert.doesNotMatch(readFileSync(outputFile, "utf8"), /label_event_id/u);
});

test("the workflow step refuses a forwarded event ID that is not the current request's, and writes no label event ID", async (t) => {
  const { step, outputFile } = await request(t);
  assert.equal(await step({ LABEL_EVENT_ID: "42" }), undefined);
  assert.match(readFileSync(outputFile, "utf8"), /^consumed=false\n/u);
  assert.doesNotMatch(readFileSync(outputFile, "utf8"), /label_event_id/u);
});

test("the workflow step reports a request that is not current, and starts nothing", async (t) => {
  const { step, outputFile, summaryFile } = await request(t, {
    actor: "another-actor",
  });
  assert.equal(await step(), undefined);
  assert.match(readFileSync(outputFile, "utf8"), /^consumed=false\n/u);
  assert.equal(
    readFileSync(summaryFile, "utf8"),
    "The forwarded label request is not current or not eligible. No run started.\n",
  );
});
