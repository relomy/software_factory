import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";
import { runTask } from "./engine.mjs";
import { runExploreCommand } from "./explore.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { coordinatorIdentity } from "./sandcastle-runner-fixtures.mjs";

export const promptDirectory = join(import.meta.dirname, "prompts");

// The `{"result": ...}` examples a rendered prompt gives the model, as parsed JSON.
export function resultExamples(prompt) {
  const examples = [];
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

// Replaces each `...` placeholder with a value a careful model would write. A body needs the PR template's
// headings, which the prompt itself receives as `prTemplate`, so it is filled from that.
export function fillPlaceholders(value, key, prTemplate) {
  if (value === "...") return key === "prBody" ? prTemplate : `filled ${key}`;
  if (Array.isArray(value))
    return value.map((item) => fillPlaceholders(item, key, prTemplate));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        fillPlaceholders(item, name, prTemplate),
      ])
    );
  return value;
}

// A writers-on run whose `phaseUnderTest` goes through the real SandcastlePhaseRunner, with the model replaced
// by `reply` (stdout plus the commit it makes). Every other phase is a fixture, so the engine's own
// validation sees exactly what the real runner returned.
export async function runWithRealRunner(phaseUnderTest, reply) {
  let current;
  let advances = 1;
  const nextHead = () => String(advances++).repeat(40);
  let pending;
  const harness = await agentPhaseHarness(async () => {
    const commit = pending.commit ? nextHead() : undefined;
    if (commit) current = commit;
    return {
      stdout: `<factory-result>${JSON.stringify(pending.result)}</factory-result>`,
      commits: commit ? [{ sha: commit }] : [],
      iterations: [{}],
    };
  });
  current = await harness.runner.readHead();
  harness.runner.readHead = async () => current;
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-real-runner-"));
  const calls = [];
  const published = new Map();
  const publication = {
    git: {
      remoteBranchSha: async ({ branch }) => published.get(branch) ?? null,
      publishBranch: async ({ branch, commit }) => {
        published.set(branch, commit);
        return { branch, commit };
      },
    },
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async (args) => {
        calls.push(["create", args]);
        return {
          number: 7,
          url: "https://example.invalid/pull/7",
          draft: true,
        };
      },
      updatePullRequest: async (args) => calls.push(["edit", args]),
      postReviewComment: async () => ({ id: 1 }),
      markReady: async ({ pullRequest }) => ({ ...pullRequest, draft: false }),
    },
  };
  let checkRuns = 0;
  const phaseRunner = {
    async run(phase, context) {
      if (phase === phaseUnderTest) {
        pending = reply(context);
        return harness.runner.run(phase, context);
      }

      if (phase === "implementation") {
        current = nextHead();
        return {
          result: "implemented",
          head: current,
          prTitle: "fixture: implementation title",
          prBody: "## Summary\nx\n## Evidence\nx\n## Merge Danger\nx",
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
      execFileSync(
        "git",
        [
          "-C",
          repo,
          "remote",
          "add",
          "origin",
          "https://github.com/owner/project.git",
        ],
        { env: gitChildEnv() }
      );
      const exitCode = await runExploreCommand(
        [
          "--repo",
          repo,
          "--issue",
          "9",
          "--runner",
          "sandcastle",
          "--model",
          "gpt-6-luna",
          "--codex-home",
          "/task/auth",
          "--state-dir",
          stateDirectory,
        ],
        {
          createExploreGithub: async () => ({
            identity: { mode: "gh-fallback", login: "fixture" },
            getIssue: async () => ({
              number: 9,
              title: "Startup",
              body: "Investigate startup",
            }),
            listComments: async () => [],
            createComment: async (_issue, body) => {
              calls.push(["comment", body]);
              return { id: 1 };
            },
          }),
          createPhaseRunner: async (_options, explorationTask) => {
            harness.runner.task = explorationTask;
            return phaseRunner;
          },
        }
      );
      const file = (await readdir(stateDirectory)).find((candidateFile) =>
        candidateFile.endsWith(".json")
      );
      return {
        state: JSON.parse(await readFile(join(stateDirectory, file), "utf8")),
        calls,
        exitCode,
      };
    }
    const state = await runTask(
      {
        id: "real-runner",
        title: "Task",
        request: "Do it.",
        input: { head: await harness.runner.readHead() },
      },
      phaseRunner,
      stateDirectory,
      { coordinatorIdentity, publication }
    );
    return { state, calls };
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}
