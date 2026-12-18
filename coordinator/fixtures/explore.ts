import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { join } from "node:path";
import { main } from "../cli.ts";
import type { MainDependencies } from "../cli-dependencies.ts";
import {
  createScratchRepo,
  git,
} from "../../scripts/test-support/scratch-git-repo.ts";

export const report = {
  result: "complete",
  baseline:
    "Unmodified starting revision: parse('') expected rejection; observed rejection in parser.test.mjs.",
  experiments: [],
  missingEvidence:
    "No material experimental evidence is missing; no modified conditions were tested.",
  question: "Why does the parser reject empty input? Scope: parser only.",
  reproduction:
    "parse('') expected rejection; observed rejection in parser.test.mjs.",
  findings:
    "Observed parser.mjs:12 explicitly rejects empty input; the issue is already resolved by the existing test.",
  competingExplanations:
    "A transport failure was plausible, but the parser fails before transport is invoked.",
  solutions:
    "Document the input rule; accepting empty input could regress callers expecting validation.",
  verdict: "easy-call",
  verdictReason: "The issue is already resolved by an existing test.",
  keyPoints: ["parser.mjs:12 rejects empty input."],
  checksNotRun: [],
  nextAction: "Maintainer should confirm the documented contract.",
  limitations:
    "Only repository tests were examined; production reproduction was impractical without service access.",
  conclusion:
    "Already resolved for the tested contract; moderate confidence outside that scope.",
};

// The fixture's issue and comments are written by the operator, an owner, unless a test names another author.
const operator = { user: { login: "operator" }, author_association: "OWNER" };

// The fake adapter, in place of the factory `main` takes.
interface FixtureDependencies extends Omit<
  MainDependencies,
  "createExploreGithub"
> {
  createExploreGithub: () => Promise<object>;
}

export async function exploreFixture(t: TestContext) {
  // A comment's Actions link reads the run's environment; a CI run's would otherwise show in every comment.
  for (const name of [
    "GITHUB_SERVER_URL",
    "GITHUB_REPOSITORY",
    "GITHUB_RUN_ID",
  ])
    delete process.env[name];
  const repositoryPath = await mkdtemp(join(tmpdir(), "explore-repo-"));
  t.after(() => rm(repositoryPath, { recursive: true, force: true }));
  createScratchRepo(repositoryPath);
  git(
    repositoryPath,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/project.git",
  );
  git(repositoryPath, "commit", "--allow-empty", "-m", "seed");
  const head = git(repositoryPath, "rev-parse", "HEAD");
  const comments = [
    { body: "<!-- software-factory-report --> Earlier evidence", id: 1 },
  ];
  const published: string[] = [];
  const tasks: unknown[] = [];
  const locked: number[] = [];
  // The issues the run created, numbered after the request issue.
  const filed: { title: string; body: string; labels: string[] }[] = [];
  // The issues the run closed.
  const closed: number[] = [];
  // What the run wrote, in order.
  const writes: string[] = [];
  const github = {
    identity: { mode: "gh-fallback", login: "operator" },
    async lockConversation({ number }: { number: number }) {
      locked.push(number);
      return "locked";
    },
    async getIssue() {
      return {
        number: 9,
        title: "Parser",
        body: "$(touch forbidden) `bad` {{request}}",
        comments: 1,
        state: closed.includes(9) ? "closed" : "open",
        ...operator,
      };
    },
    async listComments() {
      return structuredClone(comments).map((comment) => ({
        ...operator,
        ...comment,
      }));
    },
    async createComment(issue: number, body: string) {
      assert.equal(issue, 9);
      published.push(body);
      writes.push("comment");
      const comment = { id: 100 + published.length, body };
      comments.push(comment);
      return structuredClone(comment);
    },
    async createIssue(issue: {
      title: string;
      body: string;
      labels: string[];
    }) {
      filed.push(structuredClone(issue));
      writes.push("issue");
      return { number: 9 + filed.length };
    },
    async closeIssue(issue: number) {
      closed.push(issue);
      writes.push("close");
      return { state: "closed" };
    },
    // Every issue the fixture creates is the operator's.
    async listIssuesCreatedBy(login: string) {
      if (login !== "operator") return [];
      return filed.map(({ title, body }, at) => ({
        number: 10 + at,
        title,
        body,
      }));
    },
  };
  // The fake adapter has no `getReference` or label methods, so only this annotation lets a typed test pass the dependencies to `main`.
  const dependencies: FixtureDependencies = {
    createExploreGithub: async () => github,
    createPhaseRunner: async (_options, task) => {
      tasks.push(task);
      return {
        async run(phase: unknown, context: { currentHead?: string }) {
          assert.equal(phase, "exploration");
          assert.equal(context.currentHead, head);
          return report;
        },
      };
    },
  };
  const args = [
    "explore",
    "--repo",
    repositoryPath,
    "--issue",
    "9",
    "--runner",
    "fixture",
    "--state-dir",
    join(repositoryPath, "state"),
  ];
  return {
    args,
    dependencies,
    github,
    published,
    tasks,
    comments,
    locked,
    filed,
    closed,
    writes,
    head,
    async saved() {
      const file = (await readdir(join(repositoryPath, "state"))).find((name) =>
        name.endsWith(".json"),
      );
      return JSON.parse(
        await readFile(join(repositoryPath, "state", file as string), "utf8"),
      );
    },
  };
}
