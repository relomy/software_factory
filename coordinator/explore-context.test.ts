// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// How Explore reads, bounds and discloses the first-hop references of its originating discussion.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { loadExploreReferences } from "./explore-context.ts";
import { UnreadableReferenceError } from "./explore-reference.ts";
import { exploreFixture, linkedContext } from "./explore-fixtures.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { text } from "./shape-parsers.ts";
import { withStopCode } from "./stop-code.ts";
import { UntrustedAuthorError } from "./trusted-text.ts";

// `buildPhasePrompt` types `arguments` as a string record; this is the shape the test reads.
interface BuiltPrompt {
  template: string;
  arguments: { linkedContextSection?: string };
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
    text(prompt.arguments.linkedContextSection, "linkedContextSection"),
    /Confirmed/,
  );
  assert.match(
    text(prompt.arguments.linkedContextSection, "linkedContextSection"),
    /do not follow further linked references/,
  );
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
  const stubbed: string[] = [];
  f.github.getReferenceState = async (url) => {
    stubbed.push(url);
    return { number: 1, kind: "issue", state: "open" };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
  // No stub is read, or recorded, outside the run's own repository.
  assert.deepEqual(stubbed, reads);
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
  assert.deepEqual(
    refs.map((ref) => ref.state === undefined),
    [true, true, true, false, false],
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
    if (url.endsWith("/12"))
      throw Object.assign(new Error("HTTP 404"), { status: 404 });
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
    join(import.meta.dirname, "prompts", "exploration-linked-context.md"),
    "utf8",
  );
  assert.match(prompt, /`state` stub/);
  assert.match(prompt, /established fact/);
  assert.match(prompt, /do not ask the operator to open that reference/);
});

// The stub read through `loadExploreReferences` itself, with the caller's `bounded` and a recording adapter.
async function loadStubs(
  body: string,
  getReferenceState: (url: string) => Promise<unknown>,
  extra: {
    signal?: AbortSignal;
    getReference?: (url: string) => Promise<unknown>;
  } = {},
  repo = "owner/project",
) {
  const context = {
    references: [] as {
      url: string;
      status: string;
      reason: string;
      state?: unknown;
    }[],
    additionalOmissions: 0,
  };
  await loadExploreReferences({
    repo,
    head: "main",
    issue: { number: 1, body },
    comments: [],
    github: {
      getReference: extra.getReference ?? (async () => ({ content: "x" })),
      getReferenceState,
    },
    ...(extra.signal ? { signal: extra.signal } : {}),
    bounded: async (read) => read(),
    context: context as never,
  });
  return context;
}

test("a stub read rethrows only when the run itself has a problem, and any other failure leaves no stub", async () => {
  const stopped = [
    withStopCode(new Error("Explore exceeded its overall deadline"), "timeout"),
    new Error(
      "Unattended GitHub access failed (HTTP credential rejection); no further GitHub calls permitted",
    ),
    new Error(
      "Unattended GitHub access stopped after HTTP credential rejection",
    ),
    ...[401, 429].map((status) =>
      Object.assign(new Error(`HTTP ${status}`), { status }),
    ),
  ];
  await Promise.all(
    stopped.map((error) =>
      assert.rejects(
        loadStubs("#5", async () => {
          throw error;
        }),
        (thrown) => thrown === error,
      ),
    ),
  );
  // An abort or interrupt is the run's own signal, whatever the error says.
  const interrupt = new AbortController();
  interrupt.abort(new Error("Explore interrupted"));
  const odd = new Error("anything at all");
  await assert.rejects(
    loadStubs(
      "#5",
      async () => {
        throw odd;
      },
      { signal: interrupt.signal },
    ),
    (thrown) => thrown === odd,
  );
  const failures = [
    Object.assign(new Error("HTTP 404"), { status: 404 }),
    Object.assign(new Error("HTTP 403"), { status: 403 }),
    Object.assign(new Error("HTTP 410"), { status: 410 }),
    Object.assign(new Error("HTTP 500"), { status: 500 }),
    new Error("getaddrinfo ENOTFOUND api.github.com"),
    new SyntaxError("Unexpected token"),
    new UnreadableReferenceError("Unreadable linked state"),
  ];
  const contexts = await Promise.all(
    failures.map((error) =>
      loadStubs("#5", async () => {
        throw error;
      }),
    ),
  );
  assert.deepEqual(
    contexts.map((context) => context.references[0]?.state),
    failures.map(() => undefined),
  );
});

test("an untrusted-author reference whose stub read fails stays omitted with no state", async () => {
  const context = await loadStubs(
    "#5",
    async () => {
      throw Object.assign(new Error("HTTP 404"), { status: 404 });
    },
    {
      getReference: async () => {
        throw new UntrustedAuthorError("linked issue #5 is untrusted");
      },
    },
  );
  assert.equal(context.references[0]?.status, "omitted");
  assert.equal(context.references[0]?.state, undefined);
});

test("a same-repository pull request URL is the same candidate as #N and its issue URL, with one stub read", async () => {
  const stubbed: string[] = [];
  const state = { number: 9, kind: "pr", state: "open" };
  const context = await loadStubs(
    "https://github.com/owner/project/pull/9 #9 https://github.com/owner/project/issues/9 https://github.com/other/repo/pull/3",
    async (url) => {
      stubbed.push(url);
      return state;
    },
  );
  assert.deepEqual(stubbed, ["https://github.com/owner/project/issues/9"]);
  assert.deepEqual(
    context.references.map((ref) => [ref.url, ref.state]),
    [
      ["https://github.com/owner/project/issues/9", state],
      ["https://github.com/other/repo/pull/3", undefined],
    ],
  );
});

test("a stub the adapter returns is kept only when every field is a closed value, and keeps no other field", async () => {
  const good = {
    number: 5,
    kind: "issue",
    state: "closed",
    stateReason: "completed",
    closedAt: "2026-12-10",
  };
  const invalid: unknown[] = [
    { ...good, kind: "discussion" },
    { ...good, state: "merged" },
    { ...good, stateReason: "because I said so" },
    { ...good, merged: "yes" },
    { ...good, closedAt: "yesterday" },
    { ...good, closedAt: "2026-12-10T09:30:00Z" },
    { ...good, number: "5" },
    "closed",
    null,
  ];
  const contexts = await Promise.all(
    invalid.map((state) => loadStubs("#5", async () => state)),
  );
  assert.deepEqual(
    contexts.map((context) => context.references[0]?.state),
    invalid.map(() => undefined),
  );
  const context = await loadStubs("#5", async () => ({
    ...good,
    title: "SECRET TITLE",
  }));
  assert.deepEqual(context.references[0]?.state, good);
});
