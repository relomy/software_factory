// The CLI's own phase runner factory: a review of the allowlisted repository gets browser validation from the tooling
// provisioned on the host.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { SandcastleRunner } from "./browser-review-runner.ts";
import { DASHBOARD_ORIGIN } from "./browser-review-fixtures.ts";
import type { CliOptions } from "./cli-options.ts";
import { makePhaseRunner } from "./cli.ts";
import { gitChildEnv } from "./git-env.ts";
import { nativeFixture } from "./sandcastle-runner-native-fixtures.ts";

interface Options {
  machServices?: { register?: string[]; lookup?: string[] };
  env: Record<string, string>;
}

async function grantsOfReview(reviewPullRequest: number | undefined) {
  const fixture = (await nativeFixture()) as {
    root: string;
    source: string;
    codexHome: string;
    head: string;
  };
  const root = await realpath(fixture.root);
  const home = process.env.HOME;
  process.env.HOME = join(root, "home");
  const tools = join(
    process.env.HOME,
    ".local/share/software-factory/browser-tools/playwright-1.65.1",
  );
  try {
    await mkdir(join(tools, "node_modules/playwright"), { recursive: true });
    await mkdir(join(tools, "browsers"));
    await writeFile(join(tools, "node_modules/playwright/index.mjs"), "");
    execFileSync(
      "git",
      ["-C", fixture.source, "remote", "add", "origin", DASHBOARD_ORIGIN],
      { env: gitChildEnv() },
    );
    // The CLI's options and task carry much more than a review's runner reads.
    const cliOptions: Partial<CliOptions> = {
      runner: "sandcastle",
      repositoryPath: fixture.source,
      reviewPullRequest,
      branch: "factory/native-test",
      model: "gpt-6-luna",
      codexHome: fixture.codexHome,
      deadlineMinutes: 15,
    };
    const task = {
      id: "review-7",
      request: "Review the change",
      input: { head: fixture.head },
    };
    const runner = (await makePhaseRunner(
      cliOptions as CliOptions,
      task,
      join(root, "state"),
      ["true"],
      [],
    )) as SandcastleRunner;
    const opened: Options[] = [];
    const turn: object = {
      stdout:
        '<factory-result>{"result":"reviewed","findings":[]}</factory-result>',
      commits: [],
      iterations: [],
      resume: async () => turn,
    };
    const answer = (command: string) => {
      if (command.includes("FACTORY_BROWSER_READY"))
        return "FACTORY_BROWSER_READY";
      if (command.includes("zsh -c")) return "factory-heredoc-probe";
      if (command.startsWith("node -e")) return "[]";
      return command === "git rev-parse HEAD" ? fixture.head : "";
    };
    // The same dependencies the runner's fixtures replace.
    Object.assign(runner, {
      resolveGitTool: () =>
        execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim(),
      sandboxProvider: (provided: Options) => provided,
      createWorktree: async () => ({
        close: async () => {},
        createSandbox: async ({ sandbox }: { sandbox: Options }) => {
          opened.push(sandbox);
          return {
            close: async () => {},
            exec: async (command: string) => ({
              exitCode: 0,
              stderr: "",
              stdout: answer(command),
            }),
            // Every turn of the review (its list, check and findings) answers a list with no findings.
            run: async () => turn,
          };
        },
      }),
    });
    await runner.run("review", {
      currentHead: fixture.head,
      startingCommit: fixture.head,
    });
    await runner.close();
    return {
      tools,
      grants: opened.flatMap((options) =>
        options.machServices ? [options.env.PLAYWRIGHT_BROWSERS_PATH] : [],
      ),
    };
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

test("the CLI gives a standalone review of the allowlisted repository the host's provisioned browser", async () => {
  const { grants, tools } = await grantsOfReview(7);
  assert.deepEqual(grants, [join(tools, "browsers")]);
});

test("the CLI gives a review within an implementation run the same browser", async () => {
  const { grants, tools } = await grantsOfReview(undefined);
  assert.deepEqual(grants, [join(tools, "browsers")]);
});
