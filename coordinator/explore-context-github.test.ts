// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The production Explore adapter's linked-reference reads, over a fake `gh`.
import assert from "node:assert/strict";
import test from "node:test";
import { loadExploreReferences } from "./explore-context.ts";
import { createExploreGithub } from "./explore.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";

// The issue and comments of these fakes are written by the operator, an owner.
const operator = { user: { login: "operator" }, author_association: "OWNER" };

interface GhCall {
  args: string[];
  options: { env?: Record<string, string> } | undefined;
}

test("production linked reads keep credentials host-side and load complete issue discussions and documents", async () => {
  const calls: GhCall[] = [];
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "explicit-credential",
      token: "fixture-secret",
      gh: async (args, options) => {
        calls.push({ args, options });
        assert.equal(options?.env?.GH_TOKEN, "fixture-secret");
        if (args[1]?.includes("/contents/"))
          return JSON.stringify({
            encoding: "base64",
            content: Buffer.from("Document text").toString("base64"),
            size: 13,
          });
        if (args.includes("--paginate"))
          return JSON.stringify([
            [{ body: "First", ...operator }],
            [{ body: "Last", ...operator }],
          ]);
        return JSON.stringify({
          number: 12,
          title: "Prior",
          body: "Evidence",
          comments: 2,
          ...operator,
        });
      },
    }),
  });
  const issue = await github.getReference(
    "https://github.com/other/repo/issues/12",
  );
  assert.ok("comments" in issue);
  assert.equal(issue.comments.at(-1)?.body, "Last");
  const doc = await github.getReference(
    "https://github.com/other/repo/blob/main/docs/contract.md",
  );
  assert.ok("content" in doc);
  assert.equal(doc.content, "Document text");
  assert.ok(
    calls.some(
      ({ args }) =>
        args[1] === "repos/other/repo/contents/docs/contract.md?ref=main",
    ),
  );
  await assert.rejects(
    github.getReference("https://example.com/private"),
    /Unsupported/,
  );
});

test("incomplete linked issue discussion and binary documents are never presented as fully read", async () => {
  for (const mode of ["discussion", "binary", "truncated"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const github = await createExploreGithub({
      repo: "owner/project",
      session: fakeWriterSession({
        mode: "gh-fallback",
        gh: async (args) => {
          if (args.includes("--paginate"))
            return JSON.stringify([
              [{ body: "Only first comment", ...operator }],
            ]);
          if (args[1]?.includes("/contents/"))
            return JSON.stringify({
              encoding: "base64",
              content: Buffer.from(
                mode === "binary" ? "a\0b" : "short",
              ).toString("base64"),
              size: 100,
            });
          return JSON.stringify({
            number: 12,
            title: "Prior",
            body: "Evidence",
            comments: 2,
            ...operator,
          });
        },
      }),
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(
      github.getReference(
        mode === "discussion"
          ? "https://github.com/owner/project/issues/12"
          : "https://github.com/owner/project/blob/main/docs/spec.md",
      ),
      /Incomplete|binary/,
    );
  }
});

test("a label failure through the Explore adapter keeps the writer token out of the error", async () => {
  const token = "fixture-label-secret";
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "explicit-credential",
      token,
      gh: async (args) => {
        if (args[1] === "user") return "operator";
        throw new Error(`HTTP 500 for token ${token}`);
      },
    }),
  });
  await assert.rejects(
    github.addIssueLabel({
      repo: "owner/project",
      issue: 9,
      label: "agent:exploring",
    }),
    (error: Error) =>
      /\[REDACTED\]/u.test(error.message) && !error.message.includes(token),
  );
});

test("a reference's state stub holds closed values only, for a merged PR, a closed issue and an untrusted author's issue", async () => {
  const stranger = { user: { login: "stranger" }, author_association: "NONE" };
  const payloads: Record<string, unknown> = {
    "repos/owner/project/issues/246": {
      number: 246,
      title: "SECRET PR TITLE",
      body: "SECRET PR BODY",
      state: "closed",
      pull_request: { merged_at: "2026-10-21T08:00:00Z" },
      ...operator,
    },
    "repos/owner/project/issues/355": {
      number: 355,
      title: "SECRET ISSUE TITLE",
      body: "SECRET ISSUE BODY",
      state: "closed",
      state_reason: "completed",
      closed_at: "2026-12-10T09:30:00Z",
      ...operator,
    },
    "repos/owner/project/issues/7": {
      number: 7,
      title: "SECRET STRANGER TITLE",
      body: "SECRET STRANGER BODY",
      state: "open",
      ...stranger,
    },
  };
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "gh-fallback",
      gh: async (args) => {
        const payload = payloads[args[1]!];
        if (!payload) throw new Error("HTTP 404");
        return JSON.stringify(payload);
      },
    }),
  });
  const base = "https://github.com/owner/project/issues/";
  const stubs = await Promise.all(
    [246, 355, 7].map((n) => github.getReferenceState(`${base}${n}`)),
  );
  assert.deepEqual(stubs, [
    {
      number: 246,
      kind: "pr",
      state: "closed",
      merged: true,
      closedAt: "2026-10-21",
    },
    {
      number: 355,
      kind: "issue",
      state: "closed",
      stateReason: "completed",
      closedAt: "2026-12-10",
    },
    { number: 7, kind: "issue", state: "open" },
  ]);
  assert.doesNotMatch(JSON.stringify(stubs), /SECRET/);
  await assert.rejects(github.getReferenceState(`${base}404`), /404/);
});

test("a closed issue over the byte budget is omitted whole yet carries its stub, with no author text", async () => {
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "gh-fallback",
      gh: async (args) => {
        if (args.includes("--paginate")) return JSON.stringify([[]]);
        return JSON.stringify({
          number: 355,
          title: "SECRET TITLE",
          body: "SECRET BODY ".repeat(1000),
          state: "closed",
          state_reason: "completed",
          closed_at: "2026-12-10T09:30:00Z",
          comments: 0,
          ...operator,
        });
      },
    }),
  });
  const context: Parameters<typeof loadExploreReferences>[0]["context"] = {
    references: [],
    additionalOmissions: 0,
  };
  await loadExploreReferences({
    repo: "owner/project",
    head: "main",
    issue: { number: 1, body: "blocked by #355" },
    comments: [],
    github,
    bounded: async (read) => read(),
    context,
  });
  const [reference] = context.references;
  assert.equal(reference?.status, "omitted");
  assert.match(reference?.reason ?? "", /byte budget/);
  assert.deepEqual(reference?.state, {
    number: 355,
    kind: "issue",
    state: "closed",
    stateReason: "completed",
    closedAt: "2026-12-10",
  });
  assert.doesNotMatch(JSON.stringify(reference), /SECRET/);
});

test("an untrusted author's issue is omitted unread but carries its stub, with no author text", async () => {
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "gh-fallback",
      gh: async () =>
        JSON.stringify({
          number: 7,
          title: "SECRET STRANGER TITLE",
          body: "SECRET STRANGER BODY",
          state: "closed",
          state_reason: "not_planned",
          closed_at: "2026-11-02T00:00:00Z",
          comments: 0,
          user: { login: "stranger" },
          author_association: "NONE",
        }),
    }),
  });
  const context: Parameters<typeof loadExploreReferences>[0]["context"] = {
    references: [],
    additionalOmissions: 0,
  };
  await loadExploreReferences({
    repo: "owner/project",
    head: "main",
    issue: { number: 1, body: "see #7" },
    comments: [],
    github,
    bounded: async (read) => read(),
    context,
  });
  const [reference] = context.references;
  assert.equal(reference?.status, "omitted");
  assert.match(reference?.reason ?? "", /untrusted author/);
  assert.deepEqual(reference?.state, {
    number: 7,
    kind: "issue",
    state: "closed",
    stateReason: "not_planned",
    closedAt: "2026-11-02",
  });
  assert.doesNotMatch(JSON.stringify(reference), /SECRET/);
});

test("a linked issue is measured by its useful text: metadata is dropped, so a raw-oversized issue is read", async () => {
  const metadata = {
    user: { login: "operator", avatar_url: "u".repeat(300) },
    author_association: "OWNER",
    url: "x".repeat(1500),
    reactions: { url: "y".repeat(1500), total_count: 3 },
  };
  const github = await createExploreGithub({
    repo: "owner/project",
    session: fakeWriterSession({
      mode: "gh-fallback",
      gh: async (args) => {
        if (args.includes("--paginate"))
          return JSON.stringify([
            [
              {
                id: 9,
                body: "Comment text",
                created_at: "2026-12-02",
                ...metadata,
              },
            ],
          ]);
        return JSON.stringify({
          number: 12,
          title: "Prior",
          body: "Evidence",
          state: "closed",
          state_reason: "completed",
          labels: [{ name: "bug", color: "ff0000", url: "z".repeat(5000) }],
          created_at: "2026-12-01",
          comments: 1,
          ...metadata,
        });
      },
    }),
  });
  const context: Parameters<typeof loadExploreReferences>[0]["context"] = {
    references: [],
    additionalOmissions: 0,
  };
  await loadExploreReferences({
    repo: "owner/project",
    head: "main",
    issue: { number: 1, body: "see #12" },
    comments: [],
    github,
    bounded: async (read) => read(),
    context,
  });
  const [reference] = context.references;
  assert.equal(reference?.status, "read");
  assert.match(reference?.reason ?? "", /reduced to its useful fields/);
  assert.deepEqual(reference?.content, {
    issue: {
      number: 12,
      title: "Prior",
      state: "closed",
      stateReason: "completed",
      labels: ["bug"],
      author: "operator",
      createdAt: "2026-12-01",
      body: "Evidence",
    },
    comments: [
      { author: "operator", createdAt: "2026-12-02", body: "Comment text" },
    ],
  });
});
