// `review --pr` runs: the saved association reaches the review path, admission refuses beside another unresolved
// record, repeated requests mint new review tasks and leave existing records untouched, the writers keep a rejected
// push's hook output under the review task's diagnostics directory, and a 403 on the review comment is explained.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGhTracker, createImplementationWriters } from "./gh.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import { issueFetcher } from "./issue-fetcher.ts";
import { renderIssueImages, type IssueImages } from "./issue-images.ts";
import {
  reviewRecords,
  runCli,
  SAVED_ID,
  snapshot,
  thrownMessage,
  withReviewRequest,
} from "./review-request-fixture.ts";
import type { CreateWriters } from "./review-admission.ts";
import type { WithSession } from "./cli-dependencies.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { testWithSeatbelt } from "./test-capabilities.ts";
import { UntrustedAuthorError } from "./trusted-text.ts";
import { gitStandIn } from "../scripts/test-support/git-stand-in.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// withReviewRequest points HOME at its fixture while a test runs; the real home is read once, at import.
const operatorHome = homedir();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The fields of a saved review record the tests read. */
interface ReviewRecord {
  sourceAssociation: unknown;
  activity: { policy: unknown; sync: { status: unknown } };
  publication: { branch: unknown; pullRequest: { number: unknown } };
}

// A saved review record holds its activity and its publication; parsed JSON is checked here before a test reads it.
function isReviewRecord(value: unknown): value is ReviewRecord {
  return (
    isRecord(value) &&
    isRecord(value.activity) &&
    isRecord(value.activity.sync) &&
    isRecord(value.publication) &&
    isRecord(value.publication.pullRequest)
  );
}

test("a review request passes the saved association to the review path, so admission and activity run", () =>
  withReviewRequest({}, async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args(), deps);
    assert.equal(out.thrown, undefined);
    assert.notEqual(out.code, 0, "the review ends checks-failed");
    const [name] = await reviewRecords(canonical);
    assert.ok(name);
    const saved: unknown = JSON.parse(
      await readFile(join(canonical, name), "utf8"),
    );
    assert.ok(isReviewRecord(saved));
    const id = name.replace(/\.json$/u, "");
    // Never the PR text's `Closes #999`, only the saved association.
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.sync.status, "confirmed");
    // The checkout is o/r, so the writers' own tracker serves the activity label; no second tracker is built.
    assert.deepEqual(created, []);
    const writes = tracker.calls
      .filter((call) => call.operation !== "read")
      .map(({ signal: _signal, ...call }) => call);
    // The labels go to the reviewed pull request; the source issue is never touched. The review ended
    // checks-failed, which needs the owner.
    assert.deepEqual(writes, [
      { operation: "add", repo: "o/r", issue: 7, label: "agent:in-progress" },
      {
        operation: "remove",
        repo: "o/r",
        issue: 7,
        label: "agent:in-progress",
      },
      {
        operation: "add",
        repo: "o/r",
        issue: 7,
        label: "agent:needs-attention",
      },
    ]);
    assert.deepEqual((saved as { activityTarget?: unknown }).activityTarget, {
      repo: "o/r",
      number: 7,
      kind: "pull-request",
    });
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [7],
    );
    assert.equal(saved.publication.pullRequest.number, 7);
    assert.equal(saved.publication.branch, `factory/${SAVED_ID}`);
    assert.match(id, /^review-7-[a-f0-9]{8}$/u);
    assert.match(out.out.join("\n"), new RegExp(`"taskId": "${id}"`, "u"));
  }));

test("a review request supplies source issue text to the phase task while labelling only the pull request", () =>
  withReviewRequest({}, async ({ tracker, deps, args }) => {
    let seen: { title?: string; request?: string } | undefined;
    let discussionSource: unknown;
    const withIssue = {
      ...deps,
      createWriters: async (
        ...input: Parameters<typeof deps.createWriters>
      ) => ({
        ...(await deps.createWriters(...input)),
        discussionReader: async (request: { sourceIssue?: unknown }) => {
          discussionSource = request.sourceIssue;
          return [];
        },
      }),
      fetchIssue: async (repo: string, issue: number) => {
        assert.equal(repo, "o/r");
        assert.equal(issue, 12);
        return { title: "Original request", body: "Acceptance criteria" };
      },
      createPhaseRunner: async () => ({
        async run(
          phase: string,
          options: { task: { title?: string; request?: string } },
        ) {
          seen = options.task;
          if (phase === "checks") return { result: "passed" };
          return { result: "failed", findings: ["red"] };
        },
      }),
    };
    return runCli(args(), withIssue).then(() => {
      assert.equal(seen?.title, "Original request");
      assert.equal(seen?.request, "Acceptance criteria");
      assert.deepEqual(discussionSource, { repo: "o/r", issue: 12 });
      assert.deepEqual(
        [...new Set(tracker.calls.map((call) => call.issue))],
        [7],
      );
    });
  }));

test("a review names its own inputs folder to the source issue read and carries the images to the phase task", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    const images = {
      directory: "",
      images: [{ path: "/x/image-1.png", alt: "Home", place: "line 1" }],
      failures: [],
    };
    let folder: string | undefined;
    let seen: { id?: string; input?: { images?: unknown } } | undefined;
    const withImages = {
      ...deps,
      fetchIssue: async (
        _repo: string,
        _issue: number,
        options?: { inputsDirectory?: string },
      ) => {
        folder = options?.inputsDirectory;
        return { title: "T", body: "B", images };
      },
      createPhaseRunner: async () => ({
        async run(
          phase: string,
          options: { task: { id?: string; input?: { images?: unknown } } },
        ) {
          seen = options.task;
          if (phase === "checks") return { result: "passed" };
          return { result: "failed", findings: ["red"] };
        },
      }),
    };
    await runCli(args(), withImages);
    assert.match(folder ?? "", /\/inputs\/review-7-[a-f0-9]{8}$/u);
    assert.ok(folder?.endsWith(`/inputs/${seen?.id}`));
    assert.deepEqual(seen?.input?.images, images);
  }));

for (const [reason, answer] of [
  ["answered 404", () => new Response("", { status: 404 })],
  ["answered 500", () => new Response("", { status: 500 })],
  [
    // A network failure that is not the 60 second limit: the signal is not aborted, so the reason is the generic one.
    "could not be downloaded",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
] as const)
  test(`a review whose image read fails (${reason}) runs on, and its prompt names the image that could not be downloaded`, () =>
    withReviewRequest({}, async ({ deps, args }) => {
      const attachment = "3f9a1c52-8d7e-4b0a-9c11-2e5d6a7b8c90";
      const gh = async (command: string[]) => {
        if (command.includes("--paginate")) return "[[]]";
        if (command.includes("Accept: application/vnd.github.html+json"))
          return JSON.stringify({ body_html: "" });
        return JSON.stringify({
          title: "T",
          body: `![Home](https://github.com/user-attachments/assets/${attachment})`,
          html_url: "https://github.com/o/r/issues/12",
          user: { login: "app[bot]", type: "Bot" },
          author_association: "OWNER",
        });
      };
      let task: { input?: { images?: IssueImages } } | undefined;
      const out = await runCli(args(), {
        ...deps,
        fetchIssue: issueFetcher(gh, {
          trust: async () => ({ appLogin: "app[bot]" }),
          images: { fetch: async () => answer() },
        }),
        createPhaseRunner: async () => ({
          async run(
            phase: string,
            options: { task: { input?: { images?: IssueImages } } },
          ) {
            task = options.task;
            if (phase === "checks") return { result: "passed" };
            return { result: "failed", findings: ["red"] };
          },
        }),
      });
      assert.equal(out.thrown, undefined);
      assert.deepEqual(task?.input?.images?.images, []);
      assert.equal(task?.input?.images?.failures.length, 1);
      const prompt = renderIssueImages(task?.input?.images);
      assert.match(prompt, /could not be downloaded/u);
      assert.ok(prompt.includes(reason), prompt);
    }));

test("a review of a pull request written by an untrusted author is refused before any model turn", () =>
  withReviewRequest(
    { pr: { author: { login: "mallory", association: "NONE" } } },
    async ({ deps, args, phases, locked }) => {
      const out = await runCli(args(), deps);
      assert.equal(out.code, 4);
      assert.match(
        out.err.join("\n"),
        /pull request #7 was written by mallory, who is not an owner, a collaborator or the factory's App/u,
      );
      assert.deepEqual(phases, []);
      // A refused request is not accepted, so its conversation is left alone.
      assert.deepEqual(locked, []);
    },
  ));

test("a review of a pull request written by the factory's App still runs", () =>
  withReviewRequest(
    {
      pr: {
        author: {
          login: "relomy-factory[bot]",
          association: "NONE",
          type: "Bot",
        },
      },
    },
    async ({ deps, args, phases }) => {
      const withApp = {
        ...deps,
        createWriters: async (
          ...input: Parameters<typeof deps.createWriters>
        ) => ({
          ...(await deps.createWriters(...input)),
          identity: { mode: "github-app", login: "relomy-factory[bot]" },
        }),
      } as typeof deps;
      const out = await runCli(args(), withApp);
      assert.equal(out.thrown, undefined);
      assert.ok(phases.length > 0);
    },
  ));

test("a review whose source issue was written by an untrusted author is refused", () =>
  withReviewRequest({}, async ({ deps, args, phases, locked }) => {
    const out = await runCli(args(), {
      ...deps,
      fetchIssue: async () => {
        throw new UntrustedAuthorError(
          "issue #12 was written by mallory, who is not an owner, a collaborator or the factory's App; the factory runs only requests written by trusted authors",
        );
      },
    });
    assert.equal(out.code, 4);
    assert.match(out.err.join("\n"), /issue #12 was written by mallory/u);
    assert.deepEqual(phases, []);
    assert.deepEqual(locked, []);
  }));

test("an accepted review request does not lock the pull request's conversation", () =>
  withReviewRequest({}, async ({ deps, args, locked }) => {
    await runCli(args(), deps);
    assert.deepEqual(locked, []);
  }));

test("a review request is refused by admission while another unresolved record exists", () =>
  withReviewRequest(
    {
      extraRecords: {
        "stuck.json": {
          taskId: "stuck",
          status: "running",
          sourceAssociation: { repo: "o/r", issue: 40 },
        },
      },
    },
    async ({ created, phases, deps, canonical, args, locked }) => {
      const out = await runCli(args(), deps);
      assert.match(
        thrownMessage(out),
        /stuck\.json.*unresolved running execution/u,
      );
      assert.deepEqual(out.out, []);
      assert.deepEqual(phases, []);
      assert.deepEqual(created, []);
      assert.deepEqual(locked, []);
      assert.deepEqual(await reviewRecords(canonical), []);
    },
  ));

test("repeated review requests mint new review task ids and modify no existing record, report or retained work", () =>
  withReviewRequest({}, async ({ deps, canonical, args }) => {
    const before = await snapshot(canonical);
    const first = await runCli(args(), deps);
    const second = await runCli(args(), deps);
    assert.equal(first.thrown, undefined);
    assert.equal(second.thrown, undefined);
    const ids = (await reviewRecords(canonical)).map((name) =>
      name.replace(/\.json$/u, ""),
    );
    assert.equal(new Set(ids).size, 2, "each request is a new review task");
    const after = await snapshot(canonical);
    // Everything that existed before (saved record, report, retained work) is byte-for-byte unchanged.
    for (const key of Object.keys(before))
      assert.equal(after[key], before[key], `${key} is unchanged`);
  }));

testWithSeatbelt(
  "review --pr gives its writers the review task's diagnostics directory, so a hook-rejected publication keeps its output tail",
  () =>
    withReviewRequest(
      {},
      async ({ root, repository, remote, deps, canonical, args }) => {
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
        const tokenDirectory = await mkdtemp(
          join(operatorHome, ".factory-review-key-test-"),
        );
        const app = fakeGithubApp({
          installedOn: ["o/r"],
          token: "synthetic-writer-canary",
        });
        const keyFile = await app.writeKey(tokenDirectory);
        let writers:
          | Awaited<ReturnType<typeof createImplementationWriters>>
          | undefined;
        const unattended = {
          ...deps,
          fetch: app.fetch,
          gh: async (ghArgs: string[]) =>
            ghArgs[0] === "api" && ghArgs[1]?.startsWith("repos/")
              ? JSON.stringify(
                  ghArgs.includes("--paginate")
                    ? [[]]
                    : {
                        title: "Source issue",
                        body: "Source request",
                        user: { login: "operator" },
                        author_association: "OWNER",
                      },
                )
              : "fixture-writer",
          // Real writers (so the real publisher), reading the pull request through the fixture's tracker.
          createWriters: async (
            options: WithSession<Parameters<CreateWriters>[0]>,
          ) => {
            writers = await createImplementationWriters(options);
            return {
              ...writers,
              tracker: (await deps.createWriters()).tracker,
            };
          },
        };
        const previous = process.env.PATH;
        process.env.PATH = `${bin}:${previous}`;
        try {
          const out = await runCli(
            args(
              "--unattended",
              ...["--writer-app-key-file", keyFile],
              ...["--writer-app-client-id", app.clientId],
              ...["--writer-app-slug", app.slug],
            ),
            unattended,
          );
          assert.equal(out.thrown, undefined);
          assert.ok(writers);
          // The target's native pre-push hook runs in publication validation, whose output tail the writers keep.
          await mkdir(join(repository, ".githooks"));
          await writeFile(
            join(repository, ".githooks", "pre-push"),
            `#!${process.execPath}\nprocess.stderr.write('hook-tail-marker\\n');\nprocess.exitCode = 1;\n`,
            { mode: 0o700 },
          );
          git(repository, "config", "core.hooksPath", ".githooks");
          git(repository, "checkout", "-q", "-b", "hooked", "main");
          git(repository, "add", ".");
          git(
            repository,
            ...[
              "-c",
              "user.name=Factory",
              "-c",
              "user.email=f@example.invalid",
            ],
            ...["commit", "-q", "-m", "hook"],
          );
          const startingCommit = git(repository, "rev-parse", "HEAD");
          const runRepository = await initializeRunRepository({
            sourcePath: repository,
            startingCommit,
            runId: "run-1",
            taskId: "diagnostic",
            taskRef: "refs/heads/factory-work",
            directory: join(root, "runtime"),
            git,
            record: async () => {},
          });
          await writeFile(join(runRepository.repositoryPath, "f.txt"), "two\n");
          git(runRepository.repositoryPath, "add", ".");
          git(
            runRepository.repositoryPath,
            ...[
              "-c",
              "user.name=Factory",
              "-c",
              "user.email=f@example.invalid",
            ],
            ...["commit", "-q", "-m", "two"],
          );
          const commit = git(runRepository.repositoryPath, "rev-parse", "HEAD");
          git(
            runRepository.repositoryPath,
            "update-ref",
            "refs/heads/factory-work",
            commit,
          );
          let tailPath: string | undefined;
          await assert.rejects(
            writers.publication.git.publishBranch({
              branch: "factory/diagnostic",
              commit,
              startingCommit,
              runRepository,
            }),
            (error) => {
              assert.ok(error instanceof Error);
              assert.match(
                error.message,
                /hook failure; publication validation/u,
              );
              tailPath = /hook-output=(\S+)\)/u.exec(error.message)?.[1];
              return true;
            },
          );
          assert.ok(tailPath, "the failure reports hook-output=");
          assert.match(
            tailPath,
            new RegExp(
              `^${join(canonical, "diagnostics", "review-7-").replaceAll(".", "\\.")}[0-9a-f]{8}/push-hook-output-tail\\.log$`,
              "u",
            ),
          );
          assert.match(await readFile(tailPath, "utf8"), /hook-tail-marker/u);
        } finally {
          process.env.PATH = previous;
          await rm(tokenDirectory, { recursive: true, force: true });
        }
      },
    ),
);

const REFUSAL =
  "gh issue comment post; POST repos/o/r/issues/7/comments; message: Resource not accessible by integration; documentation: https://docs.github.com/rest/issues/comments";

const ACTIONS_ENV = [
  "FACTORY_ACTIONS_SUMMARY",
  "GITHUB_ACTIONS",
  "GITHUB_STEP_SUMMARY",
] as const;

test("a 403 on the review comment reaches the run error, the ended-run report and the Actions summary", () =>
  withReviewRequest(
    {},
    async ({ root, repository, remote, prHead, deps, args }) => {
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
      const summaryPath = join(root, "summary.md");
      const saved = ACTIONS_ENV.map(
        (name) => [name, process.env[name]] as const,
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}:${previousPath}`;
      try {
        const app = fakeGithubApp({
          installedOn: ["o/r"],
          token: "synthetic-writer-canary",
        });
        const keyFile = await app.writeKey(keyDirectory);
        process.env.FACTORY_ACTIONS_SUMMARY = "1";
        process.env.GITHUB_ACTIONS = "true";
        process.env.GITHUB_STEP_SUMMARY = summaryPath;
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
              if (ghArgs.includes("POST"))
                throw Object.assign(new Error("gh api failed"), {
                  exitCode: 1,
                  status: 403,
                  githubMessage: "Resource not accessible by integration",
                  documentationUrl:
                    "https://docs.github.com/rest/issues/comments",
                });
              return JSON.stringify(
                ghArgs.includes("--paginate")
                  ? [[]]
                  : {
                      title: "Source issue",
                      body: "Source request",
                      user: { login: "operator" },
                      author_association: "OWNER",
                    },
              );
            },
            createWriters: async (
              options: WithSession<Parameters<CreateWriters>[0]>,
            ) => {
              const writers = await deps.createWriters();
              const real = createGhTracker({
                repo: "o/r",
                gh: options.session.gh,
                secrets: options.session.secrets,
              });
              const tracker = {
                ...writers.tracker,
                postReviewComment: real.postReviewComment,
              };
              return {
                ...writers,
                tracker,
                publication: {
                  tracker,
                  git: {
                    ...writers.publication?.git,
                    changedFiles: async () => [],
                    remoteBranchSha: async () => prHead,
                  },
                },
              };
            },
            createPhaseRunner: async () => ({
              async run(phase: string) {
                return phase === "checks"
                  ? { result: "passed" }
                  : { result: "reviewed", summary: "ok", reviewedHead: prHead };
              },
            }),
          },
        );
        assert.equal(
          out.code,
          1,
          `${String(out.thrown)}\n${out.err.join("\n")}`,
        );
        const [summaryJson, report] = out.out
          .join("\n")
          .split("--- Run report");
        assert.ok(summaryJson?.includes(REFUSAL), "run error");
        assert.ok(report?.includes(REFUSAL), "ended-run report");
        assert.ok(
          (await readFile(summaryPath, "utf8")).includes(
            `GitHub refused (HTTP 403): \`${REFUSAL}\``,
          ),
          "Actions summary",
        );
      } finally {
        process.env.PATH = previousPath;
        for (const [name, value] of saved)
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        await rm(keyDirectory, { recursive: true, force: true });
      }
    },
  ));
