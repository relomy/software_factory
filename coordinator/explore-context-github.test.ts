// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The production Explore adapter's linked-reference reads, over a fake `gh`.
import assert from "node:assert/strict";
import test from "node:test";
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
  assert.equal(issue.comments?.at(-1)?.body, "Last");
  const doc = await github.getReference(
    "https://github.com/other/repo/blob/main/docs/contract.md",
  );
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
