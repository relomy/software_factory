// `review --pr` with no saved association: the source issue comes from the pull request body's closing reference, and
// a reference that names no usable issue falls back to the no-source notice.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeGithubApp } from "./github-app-fake.ts";
import { gitStandIn } from "../scripts/test-support/git-stand-in.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  reviewRecords,
  runCli,
  thrownMessage,
  withReviewRequest,
} from "./review-request-fixture.ts";

// withReviewRequest points HOME at its fixture while a test runs; the real home is read once, at import.
const operatorHome = homedir();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

test("an unmarked PR review says no source issue was found", () =>
  withReviewRequest({ pr: { body: "ordinary PR" } }, async ({ deps, args }) => {
    let request: string | undefined;
    const withoutIssue = {
      ...deps,
      createPhaseRunner: async () => ({
        async run(_phase: string, options: { task: { request?: string } }) {
          request = options.task.request;
          return { result: "failed", findings: ["red"] };
        },
      }),
    };
    await runCli(args(), withoutIssue);
    assert.match(request ?? "", /No source issue was found/u);
  }));

// An unmarked pull request has no saved association; these tests read what the review path then receives.
const reviewWithoutAssociation = (
  body: string,
  check: (seen: {
    request: string | undefined;
    fetched: { repo: string; issue: number }[];
    state: Record<string, unknown>;
  }) => void,
) =>
  withReviewRequest({ pr: { body }, record: null }, async (fixture) => {
    const { deps, args, canonical } = fixture;
    const seen: {
      request: string | undefined;
      fetched: { repo: string; issue: number }[];
    } = { request: undefined, fetched: [] };
    await runCli(args(), {
      ...deps,
      fetchIssue: async (repo: string, issue: number) => {
        seen.fetched.push({ repo, issue });
        return { title: "Spec", body: `Spec of #${issue}` };
      },
      createPhaseRunner: async () => ({
        async run(_phase: string, options: { task: { request?: string } }) {
          seen.request = options.task.request;
          return { result: "failed", findings: ["red"] };
        },
      }),
    });
    const [name] = await reviewRecords(canonical);
    assert.ok(name);
    const state: unknown = JSON.parse(
      await readFile(join(canonical, name), "utf8"),
    );
    assert.ok(isRecord(state));
    check({ ...seen, state });
  });

test("a review of a pull request with no saved association takes its source issue from the body's closing reference", () =>
  reviewWithoutAssociation("Adds a thing.\n\nFixes #171\n", (seen) => {
    assert.deepEqual(seen.fetched, [{ repo: "o/r", issue: 171 }]);
    assert.equal(seen.request, "Spec of #171");
    assert.deepEqual(seen.state.sourceAssociation, { repo: "o/r", issue: 171 });
  }));

test("a review ignores a cross-repository closing reference and says no source issue was found", () =>
  reviewWithoutAssociation("Closes other/repo#5\n", (seen) => {
    assert.deepEqual(seen.fetched, []);
    assert.match(seen.request ?? "", /no source issue was found/iu);
    assert.match(seen.request ?? "", /no acceptance criteria were checked/iu);
  }));

test("a saved association wins over the pull request body's closing reference", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    const fetched: number[] = [];
    await runCli(args(), {
      ...deps,
      fetchIssue: async (_repo: string, issue: number) => {
        fetched.push(issue);
        return { title: "Source issue", body: "Source request" };
      },
    });
    assert.deepEqual(fetched, [12]);
  }));

// A closing reference the review cannot read as a spec falls back to the no-source path, with the reason, and saves no
// association. An untrusted author still refuses the review (above).
const unusableReference = (
  fetchIssue: () => Promise<unknown>,
  check: (
    seen: Parameters<Parameters<typeof reviewWithoutAssociation>[1]>[0],
  ) => void,
) =>
  withReviewRequest(
    { pr: { body: "Fixes #171\n" }, record: null },
    async ({ deps, args, canonical }) => {
      let request: string | undefined;
      const out = await runCli(args(), {
        ...deps,
        fetchIssue,
        createPhaseRunner: async () => ({
          async run(_phase: string, options: { task: { request?: string } }) {
            request = options.task.request;
            return { result: "failed", findings: ["red"] };
          },
        }),
      });
      assert.equal(out.thrown, undefined);
      const [name] = await reviewRecords(canonical);
      assert.ok(name);
      const state: unknown = JSON.parse(
        await readFile(join(canonical, name), "utf8"),
      );
      assert.ok(isRecord(state));
      check({ request, fetched: [], state });
    },
  );

test("a closing reference to an issue that does not exist falls back to the no-source path with the reason", () =>
  unusableReference(
    async () => {
      throw Object.assign(new Error("GitHub returned HTTP status 404"), {
        status: 404,
      });
    },
    (seen) => {
      assert.match(
        seen.request ?? "",
        /referenced issue #171 could not be used/u,
      );
      assert.match(seen.request ?? "", /was not found/u);
      assert.match(seen.request ?? "", /no acceptance criteria were checked/u);
      assert.equal(seen.state.sourceAssociation, undefined);
    },
  ));

test("a closing reference to an issue that is gone (HTTP 410) falls back to the no-source path with the reason", () =>
  unusableReference(
    async () => {
      throw Object.assign(new Error("GitHub returned HTTP status 410"), {
        status: 410,
      });
    },
    (seen) => {
      assert.match(
        seen.request ?? "",
        /referenced issue #171 could not be used/u,
      );
      assert.match(seen.request ?? "", /was not found/u);
      assert.equal(seen.state.sourceAssociation, undefined);
    },
  ));

test("a closing reference to a pull request falls back to the no-source path with the reason", () =>
  unusableReference(
    async () => ({
      title: "A pull request",
      body: "Not a spec",
      pull_request: {},
    }),
    (seen) => {
      assert.match(
        seen.request ?? "",
        /referenced issue #171 could not be used/u,
      );
      assert.match(seen.request ?? "", /is a pull request/u);
      assert.doesNotMatch(seen.request ?? "", /Not a spec/u);
      assert.equal(seen.state.sourceAssociation, undefined);
    },
  ));

test("a closing reference whose read fails for another reason still fails the review", () =>
  withReviewRequest(
    { pr: { body: "Fixes #171\n" }, record: null },
    async ({ deps, args }) => {
      const out = await runCli(args(), {
        ...deps,
        fetchIssue: async () => {
          throw Object.assign(new Error("GitHub returned HTTP status 500"), {
            status: 500,
          });
        },
      });
      assert.match(thrownMessage(out), /500/u);
    },
  ));

// Through the real App session (`--unattended`), not an injected `fetchIssue`: the session's own gate sees the 404 on
// the review's source issue read, lets the review go on and the review says why it has no source.
test("a 404 on the closing reference's issue, through the App session, falls back to the no-source notice", () =>
  withReviewRequest(
    { pr: { body: "Fixes #171\n" }, record: null },
    async ({ root, repository, remote, deps, args }) => {
      git(
        repository,
        "remote",
        "set-url",
        "origin",
        "https://github.com/o/r.git",
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "git"), gitStandIn(remote), { mode: 0o700 });
      // openWriterSession refuses an App key under a temporary directory, so it lives in the operator's real home.
      const keyDirectory = await mkdtemp(
        join(operatorHome, ".factory-review-key-test-"),
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}:${previousPath}`;
      try {
        const app = fakeGithubApp({
          installedOn: ["o/r"],
          token: "synthetic-writer-canary",
        });
        const keyFile = await app.writeKey(keyDirectory);
        const reads: string[] = [];
        let request: string | undefined;
        const out = await runCli(
          args(
            "--unattended",
            ...["--writer-app-key-file", keyFile],
            ...["--writer-app-client-id", app.clientId],
            ...["--writer-app-slug", app.slug],
          ),
          {
            ...deps,
            fetch: app.fetch,
            gh: async (ghArgs: string[]) => {
              reads.push(ghArgs.join(" "));
              throw Object.assign(new Error("gh api failed"), {
                exitCode: 1,
                status: 404,
              });
            },
            createPhaseRunner: async () => ({
              async run(
                _phase: string,
                options: { task: { request?: string } },
              ) {
                request = options.task.request;
                return { result: "failed", findings: ["red"] };
              },
            }),
          },
        );
        assert.equal(out.thrown, undefined, out.err.join("\n"));
        assert.ok(reads.some((read) => read.includes("issues/171")));
        assert.match(request ?? "", /referenced issue #171 could not be used/u);
        assert.match(request ?? "", /was not found/u);
      } finally {
        process.env.PATH = previousPath;
        await rm(keyDirectory, { recursive: true, force: true });
      }
    },
  ));
