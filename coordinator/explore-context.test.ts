// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// How Explore reads, bounds and discloses the first-hop references of its originating discussion.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, linkedContext } from "./explore-fixtures.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { text } from "./shape-parsers.ts";

// `buildPhasePrompt` types `arguments` as a string record; this is the shape the test reads.
interface BuiltPrompt {
  template: string;
  arguments: { linkedContext?: string };
}

test("Explore reads first-hop references from the full discussion and discloses its bounded context", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "Relevant prior evidence: #12 and [contract](https://github.com/owner/project/blob/main/docs/contract.md).",
  });
  const reads: string[] = [];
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
  const context = f.tasks[0]?.input.linkedContext;
  assert.equal(linkedContext(context).references[0]?.status, "read");
  assert.match(JSON.stringify(context), /Confirmed/);
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /References read/);
  assert.match(report, /issues\/12/);
  assert.match(report, /first-hop/);
  assert.match(report, /not followed/);
  assert.deepEqual((await f.saved()).linkedContext, context);
  const prompt: BuiltPrompt = await buildPhasePrompt(
    "exploration",
    f.tasks[0]!,
    {},
    [],
  );
  assert.match(
    text(prompt.arguments.linkedContext, "linkedContext"),
    /Confirmed/,
  );
  assert.match(prompt.template, /Do not follow further linked references/);
});

test("Explore limits linked reads and explicitly reports inaccessible, unsupported and over-budget context", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "#10 #11 #12 #13 #14 #15 https://example.com/spec #10",
  });
  const reads: string[] = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    if (url.endsWith("/10")) throw new Error("Private document inaccessible");
    if (url.endsWith("/11")) return { content: "x".repeat(9000) };
    return { content: "Known evidence" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(reads.length, 5);
  const refs = linkedContext((await f.saved()).linkedContext).references;
  assert.deepEqual(
    refs.map((ref) => ref.status),
    ["inaccessible", "omitted", "read", "read", "read", "omitted", "omitted"],
  );
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /issues\/10: inaccessible/);
  assert.match(report, /byte budget/);
  assert.match(report, /example.com\/spec: omitted/);
  assert.doesNotMatch(JSON.stringify(f.tasks[0]), /x{9000}/);
});

test("relative document links are read at the recorded starting revision", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body: "Read [contract](docs/contract.md) and [outside](../secret.md).",
  });
  const reads: string[] = [];
  f.github.getReference = async (url) => {
    reads.push(url);
    return { content: "Known contract" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(reads, [
    `https://github.com/owner/project/blob/${f.head}/docs/contract.md`,
  ]);
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /secret.md: omitted/);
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
  const context = linkedContext((await f.saved()).linkedContext);
  assert.equal(reads, 5);
  assert.equal(
    context.references.filter((ref) => ref.status === "read").length,
    3,
  );
  assert.equal(context.references.length, 20);
  assert.equal(context.additionalOmissions, 5);
  assert.deepEqual(
    f.tasks[0]?.input.comments.map((comment) => comment.body),
    f.comments.slice(0, -1).map((comment) => comment.body),
  );
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /5 additional distinct references omitted/);
});

test("deadline failure notices retain linked context limitations without a rescue investigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  f.comments.push({ body: "https://example.com/spec" });
  let entered: (value?: unknown) => void;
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
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /example.com\/spec: omitted/);
  assert.match(report, /first-hop/);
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
    text((await f.saved()).error, "error"),
    /Complete originating discussion exceeds/,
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
      f.dependencies,
    ),
    0,
  );
  assert.equal(f.tasks.length, 1);
  assert.equal(f.published[0], state.report);
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /issues\/12: inaccessible/);
});

test("Explore never fetches references outside its own repository and reports them as out-of-scope", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({
    body:
      "Prior art: https://github.com/other/repo/issues/5, other/repo#6, " +
      "[doc](https://github.com/other/repo/blob/main/docs/a.md), " +
      "Owner/Project#7 and https://github.com/OWNER/PROJECT/issues/8.",
  });
  const reads: string[] = [];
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
  const refs = linkedContext((await f.saved()).linkedContext).references;
  assert.deepEqual(
    refs.map((ref) => ref.status),
    ["out-of-scope", "out-of-scope", "out-of-scope", "read", "read"],
  );
  const [report] = f.published;
  assert.ok(report);
  assert.match(report, /other\/repo\/issues\/5: out-of-scope — /);
  assert.match(report, /other\/repo\/blob\/main\/docs\/a.md: out-of-scope/);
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

test("every same-repository candidate carries a state stub, read or not, and a failed stub read invents none", async (t) => {
  const f = await exploreFixture(t);
  f.comments.push({ body: "#10 #11 #12 #13 #14 #15 #16 other/repo#9" });
  const stubbed: string[] = [];
  f.github.getReferenceState = async (url) => {
    stubbed.push(url);
    if (url.endsWith("/12")) throw new Error("HTTP 500");
    return {
      number: Number(url.split("/").pop()),
      kind: "issue",
      state: "open",
    };
  };
  f.github.getReference = async (url) => {
    if (url.endsWith("/10")) throw new Error("pull request");
    if (url.endsWith("/11")) return { content: "x".repeat(9000) };
    if (url.endsWith("/12")) throw new Error("HTTP 500");
    return { content: "Known" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  const refs = linkedContext((await f.saved()).linkedContext).references;
  const states = refs.map((ref) => [ref.status, ref.state === undefined]);
  assert.deepEqual(states, [
    ["inaccessible", false],
    ["omitted", false],
    ["inaccessible", true],
    ["read", false],
    ["read", false],
    ["omitted", false],
    ["omitted", false],
    ["out-of-scope", true],
  ]);
  assert.equal(stubbed.length, 7);
  assert.ok(!stubbed.some((url) => url.includes("other/repo")));
});

test("the exploration prompt makes a reference's stub state an established fact, not a check for the operator", async () => {
  const prompt = await readFile(
    join(import.meta.dirname, "prompts", "exploration.md"),
    "utf8",
  );
  assert.match(prompt, /`state` stub/);
  assert.match(prompt, /established fact/);
  assert.match(prompt, /Do not hand it to the operator as a check/);
});
