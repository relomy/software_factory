import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { runTask } from "./engine.ts";
import { runExploreCommand } from "./explore.ts";
import { hostGit } from "./host-git.ts";
import type { PhaseContext, RunTaskOptions } from "./run-task-types.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { coordinatorIdentity } from "./sandcastle-runner-fixtures.ts";

// The issue an Explore run reads from its tracker.
type ExploreIssue = Awaited<
  ReturnType<
    Awaited<
      ReturnType<Parameters<typeof runExploreCommand>[1]["createExploreGithub"]>
    >["getIssue"]
  >
>;

export const promptDirectory = join(import.meta.dirname, "prompts");

// The `{"result": ...}` examples a rendered prompt gives the model, as parsed JSON.
export function resultExamples(prompt: string) {
  const examples: unknown[] = [];
  for (const match of prompt.matchAll(/\{"result":/gu)) {
    let depth = 0;
    let inString = false;
    for (let index = match.index; index < prompt.length; index += 1) {
      const character = prompt[index];
      if (inString) {
        if (character === "\\") index += 1;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        examples.push(JSON.parse(prompt.slice(match.index, index + 1)));
        break;
      }
    }
  }
  return examples;
}

// Replaces each `...` placeholder with a value a careful model would write.
export function fillPlaceholders(value: unknown, key?: string): unknown {
  if (value === "...") return `filled ${key}`;
  if (Array.isArray(value))
    return value.map((item) => fillPlaceholders(item, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        fillPlaceholders(item, name),
      ]),
    );
  return value;
}

// A writers-on run whose `phaseUnderTest` goes through the real SandcastlePhaseRunner, with the model replaced
// by `reply` (stdout plus the commit it makes). Every other phase is a fixture, so the engine's own
// validation sees exactly what the real runner returned.
// A reply is the model's turn: its result (or raw `stdout`, to script an unreadable block), whether it commits, and
// the turn that answers a resume of it (the Continuation, then the correction turn).
export interface ModelReply {
  result?: unknown;
  stdout?: string;
  commit: boolean;
  then?: ModelReply;
}

export async function runWithRealRunner(
  phaseUnderTest: string,
  reply: (context: PhaseContext) => ModelReply,
  // The body of the issue an Explore run is asked about; its footer selects the prompt.
  { issueBody = "Investigate startup" } = {},
) {
  let advances = 1;
  const nextHead = () => String(advances++).repeat(40);
  let pending: ModelReply | undefined;
  const resumePrompts: string[] = [];
  const turnFor = (turn: ModelReply): Record<string, unknown> => {
    const commit = turn.commit ? nextHead() : undefined;
    if (commit) setHead(commit);
    return {
      stdout:
        turn.stdout ??
        `<factory-result>${JSON.stringify(turn.result)}</factory-result>`,
      commits: commit ? [{ sha: commit }] : [],
      iterations: [{}],
      ...(turn.then
        ? {
            resume: async (prompt: string) => {
              resumePrompts.push(prompt);
              return turnFor(turn.then!);
            },
          }
        : {}),
    };
  };
  const model = async () => turnFor(pending!);
  const harness = await agentPhaseHarness(model);
  // The harness whose runner runs the phase under test; Explore builds its own runner for the task it made.
  let real = harness;
  let current = harness.head;
  // A fixture phase's commit and the model's both move the task branch head the sandbox reports.
  const setHead = (head: string) => {
    current = head;
    real.sandbox.head = head;
  };
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-real-runner-"));
  const calls: [string, unknown][] = [];
  const published = new Map<string, string>();
  const publication = {
    git: {
      changedFiles: async () => [],
      remoteBranchSha: async ({ branch }: { branch: string }) =>
        published.get(branch) ?? null,
      publishBranch: async ({
        branch,
        commit,
      }: {
        branch: string;
        commit: string;
      }) => {
        published.set(branch, commit);
        return { branch, commit };
      },
    } as NonNullable<RunTaskOptions["publication"]>["git"],
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async (args: unknown) => {
        calls.push(["create", args]);
        return {
          number: 7,
          url: "https://example.invalid/pull/7",
          draft: true,
        };
      },
      updatePullRequest: async (args: unknown) => calls.push(["edit", args]),
      postReviewComment: async () => ({ id: 1 }),
      markReady: async ({
        pullRequest,
      }: {
        pullRequest: Record<string, unknown>;
      }) => ({
        ...pullRequest,
        draft: false,
      }),
    },
  };
  let checkRuns = 0;
  const phaseRunner = {
    async run(phase: string, context: PhaseContext) {
      if (phase === phaseUnderTest) {
        pending = reply(context);
        return real.runner.run(phase, context);
      }

      if (phase === "implementation") {
        setHead(nextHead());
        return {
          result: "implemented",
          head: current,
          ...prTextFields,
          prTitle: "fixture: implementation title",
        };
      }
      if (phase === "checks") {
        if (context.baseline) return { result: "passed" };
        checkRuns += 1;
        return phaseUnderTest === "correction" && checkRuns === 1
          ? { result: "failed", findings: ["check failed"] }
          : { result: "passed" };
      }
      return { result: "reviewed", head: current, reviewedHead: current };
    },
  };
  try {
    if (phaseUnderTest === "exploration") {
      const repo = harness.runner.sourceRepositoryPath;
      hostGit(
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/owner/project.git",
      );
      const exitCode = await runExploreCommand(
        [
          "--repo",
          repo,
          "--issue",
          "9",
          "--runner",
          "sandcastle",
          "--claude-token-file",
          harness.claudeTokenFile!,
          "--state-dir",
          stateDirectory,
        ],
        {
          createExploreGithub: async () => ({
            identity: { mode: "gh-fallback", login: "fixture" },
            getIssue: async () =>
              ({
                number: 9,
                title: "Startup",
                body: issueBody,
                user: { login: "fixture" },
                author_association: "OWNER",
              }) as ExploreIssue,
            listComments: async () => [],
            lockConversation: async () => "locked",
            createComment: async (_issue, body) => {
              calls.push(["comment", body]);
              return { id: 1 };
            },
            createIssue: () => {
              throw new Error("an ordinary Explore creates no issue");
            },
            listIssuesCreatedBy: () => {
              throw new Error("an ordinary Explore creates no issue");
            },
            closeIssue: () => {
              throw new Error("an ordinary Explore closes no issue");
            },
          }),
          // A runner for the task Explore made, in the same source checkout.
          createPhaseRunner: async (_options, explorationTask) => {
            real = await agentPhaseHarness(model, {
              task: explorationTask,
              repositoryPath: repo,
            });
            real.sandbox.head = current;
            return phaseRunner;
          },
        },
      );
      const file = (await readdir(stateDirectory)).find((candidateFile) =>
        candidateFile.endsWith(".json"),
      );
      return {
        state: JSON.parse(
          await readFile(join(stateDirectory, file!), "utf8"),
        ) as Record<string, unknown>,
        calls,
        exitCode,
        resumePrompts,
      };
    }
    const state = await runTask(
      {
        id: "real-runner",
        title: "Task",
        request: "Do it.",
        input: { head: current },
      },
      phaseRunner,
      stateDirectory,
      { coordinatorIdentity, publication },
    );
    return { state, calls, resumePrompts };
  } finally {
    await harness.cleanup();
    if (real !== harness) await real.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}
