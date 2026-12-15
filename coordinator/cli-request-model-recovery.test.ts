// A `run --issue` request reads its issue's footer once, at run start. Its only recovery is publication recovery
// (`--resume-checks` is refused beside `--issue`), which reuses the saved selection whatever the issue says now.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import type { RunnerArguments } from "./cli-config-fixtures.ts";
import { quiet, withSource } from "./cli-independent-task-fixtures.ts";
import type { RunContext } from "./cli-independent-task-fixtures.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { createGitPublisher } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

for (const route of ["--route-saved-state", "--recover-publication"])
  test(`${route} recovers on the saved selection after the issue's footer changes`, () =>
    withSource(async ({ source, stateDir, root }) => {
      git(
        source,
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
      );
      const remote = join(root, "remote.git");
      createScratchRepo(remote, { bare: true });
      const rejection = join(remote, "hooks", "pre-receive");
      await writeFile(rejection, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      git(source, "remote", "add", "fixture", remote);
      let issueBody = "Do it.\n\nModel: `codex/gpt-6.1-terra`";
      const selections: unknown[] = [];
      const tracker = {
        lockConversation: async () => "locked" as const,
        findPullRequest: async () => undefined,
        createDraftPullRequest: async ({ head }: { head: string }) => ({
          number: 3,
          draft: true,
          state: "open",
          head,
          baseBranch: "main",
        }),
      };
      const dependencies = {
        fetchIssue: async () => ({ title: "Task", body: issueBody }),
        fetchOpenBlockers: async () => [],
        createWriters: async () => ({
          tracker,
          publication: {
            git: createGitPublisher({
              secrets: () => [],
              repositoryPath: source,
              remote: "fixture",
              repo: undefined,
              env: undefined,
              access: undefined,
              diagnosticsDirectory: undefined,
            }),
            tracker,
          },
          report: { local: true },
        }),
        createPhaseRunner: async (options: RunnerArguments[0]) => {
          selections.push(options.modelSelection);
          return {
            async run(phase: string, context: RunContext) {
              if (phase !== "implementation") return { result: "passed" };
              const { repositoryPath, taskRef } = context.runRepository;
              git(
                repositoryPath,
                "-c",
                "user.name=Factory Test",
                "-c",
                "user.email=factory@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "implementation",
              );
              const head = git(repositoryPath, "rev-parse", "HEAD");
              git(repositoryPath, "update-ref", taskRef, head);
              return { result: "implemented", head, ...prTextFields };
            },
          };
        },
      };
      const args = [
        "run",
        "--issue",
        "29",
        "--repo",
        source,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        "--codex-home",
        join(root, "codex"),
        "--claude-token-file",
        join(root, "token"),
        route,
      ];
      const saved = async () =>
        JSON.parse(
          await readFile(
            join(stateDir, "github-owner-repo-issue-29.json"),
            "utf8",
          ),
        ) as { executionConfig: Record<string, unknown> };
      // The push is rejected, so the first run ends with its publication unfinished.
      assert.equal(await quiet(args, dependencies), 1);
      const original = await saved();

      issueBody = "Do it.\n\nModel: `claude/claude-sonnet-5-5`";
      await rm(rejection);
      assert.equal(await quiet(args, dependencies), 0);

      const selection = { provider: "codex", model: "gpt-6.1-terra" };
      assert.deepEqual(selections, [selection, selection]);
      const recovered = await saved();
      assert.deepEqual(recovered.executionConfig, original.executionConfig);
      assert.deepEqual(recovered.executionConfig.modelSelection, selection);
      assert.equal(
        recovered.executionConfig.modelSelectionSource,
        "request footer",
      );
    }));
