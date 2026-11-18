// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.mjs";
import { exploreFixture } from "./fixtures/explore.mjs";
import { createExploreGithub } from "./explore.mjs";
import { buildPhasePrompt } from "./prompts.mjs";

test("Explore reads first-hop references from the full discussion and discloses its bounded context", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "Relevant prior evidence: #12 and [contract](https://github.com/owner/project/blob/main/docs/contract.md).",
  });
  const reads = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    return url.includes("/issues/")
      ? {
          title: "Prior diagnosis",
          body: "Transport excluded; see #99",
          comments: [{ body: "Confirmed" }],
        }
      : { content: "Empty input is rejected." };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(reads, [
    "https://github.com/owner/project/issues/12",
    "https://github.com/owner/project/blob/main/docs/contract.md",
  ]);
  const context = f.tasks[0].input.linkedContext;
  assert.equal(context.references[0].status, "read");
  assert.match(JSON.stringify(context), /Confirmed/);
  assert.match(f.published[0], /References read/);
  assert.match(f.published[0], /issues\/12/);
  assert.match(f.published[0], /first-hop/);
  assert.match(f.published[0], /not followed/);
  assert.deepEqual((await f.saved()).linkedContext, context);
  const prompt = await buildPhasePrompt("exploration", f.tasks[0], {}, []);
  assert.match(prompt.arguments.linkedContext, /Confirmed/);
  assert.match(prompt.template, /Do not follow further linked references/);
});

test("production linked reads keep credentials host-side and load complete issue discussions and documents", async () => {
  const calls = [];
  const github = await createExploreGithub({
    repo: "owner/project",
    env: { FACTORY_WRITER_TOKEN: "fixture-secret" },
    gh: async (args, options) => {
      calls.push({ args, options });
      assert.equal(options.env.GH_TOKEN, "fixture-secret");
      if (args[1] === "user") return "writer";
      if (args[1].includes("/contents/"))
        return JSON.stringify({
          encoding: "base64",
          content: Buffer.from("Document text").toString("base64"),
          size: 13,
        });
      if (args.includes("--paginate"))
        return JSON.stringify([[{ body: "First" }], [{ body: "Last" }]]);
      return JSON.stringify({
        number: 12,
        title: "Prior",
        body: "Evidence",
        comments: 2,
      });
    },
  });
  const issue = await github.getReference(
    "https://github.com/other/repo/issues/12"
  );
  assert.equal(issue.comments.at(-1).body, "Last");
  const doc = await github.getReference(
    "https://github.com/other/repo/blob/main/docs/contract.md"
  );
  assert.equal(doc.content, "Document text");
  assert.ok(
    calls.some(
      ({ args }) =>
        args[1] === "repos/other/repo/contents/docs/contract.md?ref=main"
    )
  );
  await assert.rejects(
    github.getReference("https://example.com/private"),
    /Unsupported/
  );
});

test("Explore limits linked reads and explicitly reports inaccessible, unsupported and over-budget context", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "#10 #11 #12 #13 #14 #15 https://example.com/spec #10",
  });
  const reads = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    if (url.endsWith("/10")) throw new Error("Private document inaccessible");
    if (url.endsWith("/11")) return { content: "x".repeat(9000) };
    return { content: "Known evidence" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(reads.length, 5);
  const refs = (await f.saved()).linkedContext.references;
  assert.deepEqual(
    refs.map((ref) => ref.status),
    ["inaccessible", "omitted", "read", "read", "read", "omitted", "omitted"]
  );
  assert.match(f.published[0], /issues\/10: inaccessible/);
  assert.match(f.published[0], /byte budget/);
  assert.match(f.published[0], /example.com\/spec: omitted/);
  assert.doesNotMatch(JSON.stringify(f.tasks[0]), /x{9000}/);
});

test("relative document links are read at the recorded starting revision", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "Read [contract](docs/contract.md) and [outside](../secret.md).",
  });
  const reads = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    return { content: "Known contract" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(reads, [
    `https://github.com/owner/project/blob/${f.head}/docs/contract.md`,
  ]);
  assert.match(f.published[0], /secret.md: omitted/);
});

test("aggregate byte and candidate bounds preserve origin discussion while disclosing omissions", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: Array.from({ length: 25 }, (_, i) => `#${i + 20}`).join(" "),
  });
  let reads = 0;
  f.github.getReference = async () => {
    reads++;
    return { content: "e".repeat(8000) };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  const context = (await f.saved()).linkedContext;
  assert.equal(reads, 5);
  assert.equal(
    context.references.filter((ref) => ref.status === "read").length,
    3
  );
  assert.equal(context.references.length, 20);
  assert.equal(context.additionalOmissions, 5);
  assert.deepEqual(f.tasks[0].input.comments, f.comments.slice(0, -1));
  assert.match(f.published[0], /5 additional distinct references omitted/);
});

test("deadline failure notices retain linked context limitations without a rescue investigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  f.comments.push({ body: "https://example.com/spec" });
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    run() {
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.match(f.published[0], /example.com\/spec: omitted/);
  assert.match(f.published[0], /first-hop/);
});

test("mandatory origin context fails explicitly before any optional linked read when it cannot fit", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({ body: "#12 " + "x".repeat(65536) });
  f.github.getReference = async () => {
    assert.fail("must not load links before the full origin fits");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.published.length, 0);
  assert.match(
    (await f.saved()).error,
    /Complete originating discussion exceeds/
  );
});

test("saved publication retry preserves linked omissions and does not read context or investigate again", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({ body: "#12" });
  f.github.getReference = async () => {
    throw new Error("inaccessible");
  };
  const createComment = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("publication unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const state = await f.saved();
  f.github.getReference = async () => {
    assert.fail("retry must not reload context");
  };
  f.github.createComment = createComment;
  assert.equal(
    await main(
      ["explore", "publish", ...f.args.slice(1), "--run-id", state.runId],
      f.dependencies
    ),
    0
  );
  assert.equal(f.tasks.length, 1);
  assert.equal(f.published[0], state.report);
  assert.match(f.published[0], /issues\/12: inaccessible/);
});

test("incomplete linked issue discussion and binary documents are never presented as fully read", async () => {
  for (const mode of ["discussion", "binary", "truncated"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const github = await createExploreGithub({
      repo: "owner/project",
      env: {},
      gh: async (args) => {
        if (args[1] === "user") return "writer";
        if (args.includes("--paginate"))
          return JSON.stringify([[{ body: "Only first comment" }]]);
        if (args[1].includes("/contents/"))
          return JSON.stringify({
            encoding: "base64",
            content: Buffer.from(mode === "binary" ? "a\0b" : "short").toString(
              "base64"
            ),
            size: 100,
          });
        return JSON.stringify({
          number: 12,
          title: "Prior",
          body: "Evidence",
          comments: 2,
        });
      },
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(
      github.getReference(
        mode === "discussion"
          ? "https://github.com/owner/project/issues/12"
          : "https://github.com/owner/project/blob/main/docs/spec.md"
      ),
      /Incomplete|binary/
    );
  }
});

test("Explore never fetches references outside its own repository and reports them as out-of-scope", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body:
      "Prior art: https://github.com/other/repo/issues/5, other/repo#6, " +
      "[doc](https://github.com/other/repo/blob/main/docs/a.md), " +
      "Owner/Project#7 and https://github.com/OWNER/PROJECT/issues/8.",
  });
  const reads = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    return { content: "Known evidence" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  // The comparison is case-insensitive, so only the run's own repository is read.
  assert.deepEqual(reads, [
    "https://github.com/Owner/Project/issues/7",
    "https://github.com/OWNER/PROJECT/issues/8",
  ]);
  const refs = (await f.saved()).linkedContext.references;
  assert.deepEqual(
    refs.map((ref) => ref.status),
    ["out-of-scope", "out-of-scope", "out-of-scope", "read", "read"]
  );
  assert.match(f.published[0], /other\/repo\/issues\/5: out-of-scope — /);
  assert.match(
    f.published[0],
    /other\/repo\/blob\/main\/docs\/a.md: out-of-scope/
  );
});

test("out-of-scope references do not consume the linked-reference attempt budget", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body:
      Array.from({ length: 6 }, (_, i) => `other/repo#${i + 1}`).join(" ") +
      " " +
      Array.from({ length: 5 }, (_, i) => `#${i + 20}`).join(" "),
  });
  let reads = 0;
  f.github.getReference = async () => {
    reads++;
    return { content: "Known evidence" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(reads, 5);
});
