// One forwarded request through the receiver (`prepareForwardedRequest`) and the real writer session over the GitHub
// App fake, with a fake `gh` that answers the receiver's calls for issue or pull request 5 and records each call.
// `origin` is the origin repository of a checkout already at the standard path; `null` means there is none yet.
// With `upstream`, the receiver's own source checkout preparation runs against a local repository standing in for
// GitHub's (one commit on `main`, holding `factoryJson` as `.factory.json` unless it is undefined); without it,
// preparation is recorded only.
import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { openWriterSession } from "../coordinator/writer-session.ts";
import { writerFixture } from "../coordinator/writer-session-fixtures.ts";
import {
  type OpenForwardedSession,
  prepareForwardedRequest,
  prepareSourceCheckout,
  runForwardedRequestStep,
} from "./forwarded-request.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

export const results = "relomy/dk_results";
export const validFactoryJson = JSON.stringify({ checks: ["npm test"] });

async function upstreamRepository(path: string, factoryJson?: string) {
  createScratchRepo(path);
  if (factoryJson !== undefined) {
    await writeFile(join(path, ".factory.json"), factoryJson);
    git(path, "add", ".factory.json");
  }
  git(path, "commit", "--allow-empty", "-qm", "seed");
  return path;
}

type Prepare = typeof prepareSourceCheckout;

// The receiver's preparation with the canonical origin of `repository` fetched from `upstream` instead.
function redirectedPreparation(upstream: string): Prepare {
  return (repository, checkout, access) => {
    const count = Number(access.env.GIT_CONFIG_COUNT ?? "0");
    return prepareSourceCheckout(repository, checkout, {
      ...access,
      env: {
        ...access.env,
        GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: `url.${upstream}.insteadOf`,
        [`GIT_CONFIG_VALUE_${count}`]: `https://github.com/${repository}.git`,
      },
    });
  };
}

export async function forwardedRequest(
  t: TestContext,
  {
    options = {},
    actor = "relomy",
    repository = results,
    origin = repository,
    operation = "explore",
    upstream,
  }: {
    options?: FakeGithubAppOptions;
    actor?: string;
    repository?: string;
    origin?: string | null;
    operation?: string;
    upstream?: { factoryJson?: string };
  } = {},
) {
  const endpoint = `repos/${repository}/issues/5`;
  const f = await writerFixture(t);
  const home = join(f.root, "home");
  const checkout = join(
    home,
    ".local/share/software-factory/checkouts",
    repository,
  );
  if (origin !== null) {
    git(
      f.repo,
      "remote",
      "set-url",
      "origin",
      `https://github.com/${origin}.git`,
    );
    await mkdir(dirname(checkout), { recursive: true });
    await rename(f.repo, checkout);
  }
  const app = fakeGithubApp({ installedOn: [repository], ...options });
  const keyFile = await app.writeKey(f.privateDirectory);
  const calls: string[] = [];
  const prepared: string[][] = [];
  const label = `agent:${operation}`;
  const env = (overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    NUMBER: "5",
    LABEL_EVENT_ID: "41",
    TARGET_REPO: repository,
    OPERATION: operation,
    HOME: home,
    FORWARDED_APP_KEY_FILE: keyFile,
    FORWARDED_APP_CLIENT_ID: app.clientId,
    FORWARDED_APP_SLUG: app.slug,
    FACTORY_CODEX_HOME: f.root,
    ...overrides,
  });
  const openSession: OpenForwardedSession = (args, sessionOptions) =>
    openWriterSession(args, {
      ...sessionOptions,
      fetch: app.fetch,
      stateDirectory: defaultStateDirectory(),
      gh: async (argv, settings) => {
        assert.ok(app.tokens.includes(settings?.env?.GH_TOKEN ?? ""));
        const [, path] = argv;
        calls.push(argv.includes("DELETE") ? `DELETE ${path}` : `GET ${path}`);
        if (path === endpoint)
          return JSON.stringify({
            state: "open",
            labels: [{ name: label }],
            ...(operation === "review" || operation === "update-branch"
              ? { pull_request: {} }
              : {}),
          });
        if (path === `repos/${repository}/pulls/5`) {
          const ref = { repo: { full_name: repository } };
          return JSON.stringify({ head: ref, base: ref });
        }
        if (path === `${endpoint}/events`)
          return JSON.stringify([
            [
              {
                id: 41,
                event: "labeled",
                created_at: "2026-12-03T00:00:00Z",
                actor: { login: actor },
                label: { name: label },
              },
            ],
          ]);
        if (path === `${endpoint}/labels/${label}` && argv.includes("DELETE"))
          return "";
        assert.fail("unexpected forwarded request operation");
      },
    });
  const upstreamPath =
    upstream &&
    (await upstreamRepository(join(f.root, "upstream"), upstream.factoryJson));
  const real = upstreamPath ? redirectedPreparation(upstreamPath) : undefined;
  const prepare: Prepare = async (name, path, access) => {
    calls.push("prepare");
    prepared.push([name, path]);
    await real?.(name, path, access);
  };
  // Whether the request was consumed; the step below reads the checkout it was prepared in.
  const run = async (overrides: NodeJS.ProcessEnv = {}) =>
    (await prepareForwardedRequest(env(overrides), openSession, prepare))
      .consumed;
  // The workflow step: its outputs and summary files sit in the fixture's directory.
  const outputFile = join(f.root, "github-output");
  const summaryFile = join(f.root, "step-summary");
  const step = (overrides: NodeJS.ProcessEnv = {}) =>
    runForwardedRequestStep(
      env({
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        ...overrides,
      }),
      openSession,
      prepare,
    );
  return {
    app,
    keyFile,
    run,
    step,
    outputFile,
    summaryFile,
    calls,
    checkout,
    home,
    prepared,
    endpoint,
    upstream: upstreamPath,
  };
}
