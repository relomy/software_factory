// Test-only: a Source repository as GitHub reports it to the onboarding command, over the gh fake and the GitHub App
// fake, and the assertion that the command wrote nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fakeGh } from "../coordinator/gh-fake.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { privateDirectory } from "../coordinator/writer-access-fixtures.ts";

export const repository = "relomy/served";
// Spelled out, not imported, so the test does not agree with the module by construction.
const REQUEST_LABELS = [
  "agent:implement",
  "agent:explore",
  "agent:review",
  "agent:in-progress",
  "agent:needs-attention",
];
const VALID_CONFIG = JSON.stringify({ checks: ["npm test"] });
// The runner's isolated `HOME`, restored after each test, however many fixtures the test made.
const RUNNER_HOME = process.env.HOME;

interface Served {
  app?: FakeGithubAppOptions;
  config?: string | undefined;
  labels?: string[];
  secrets?: string[];
  /** gh calls (a substring of the joined arguments) that fail as GitHub refusing them. */
  fail?: string[];
}

// By default fully onboarded. Secrets are listed by name only: GitHub never returns a secret's value. The labels and
// secrets the command creates are listed on the next read, so a second run sees the first run's writes. `HOME` is a
// fresh private directory, so the shared dispatch token file is absent until `writeDispatchToken`.
export async function served(t: TestContext, options: Served = {}) {
  const app = fakeGithubApp(options.app ?? { installedOn: [repository] });
  const keyFile = await app.writeKey(await privateDirectory(t));
  const home = await privateDirectory(t);
  process.env.HOME = home;
  t.after(() => {
    if (RUNNER_HOME === undefined) delete process.env.HOME;
    else process.env.HOME = RUNNER_HOME;
  });
  const config = "config" in options ? options.config : VALID_CONFIG;
  const labels = new Set(options.labels ?? REQUEST_LABELS);
  const secrets = new Set(options.secrets ?? ["FACTORY_DISPATCH_TOKEN"]);
  // A write GitHub refuses, or the write applied to the fixture's state.
  const write = (set: Set<string>) => (args: string[]) =>
    (options.fail ?? []).some((call) => args.join(" ").includes(call))
      ? new Error(`gh ${args[0] ?? ""} failed (exit 1): HTTP 403`)
      : (set.add(args[2] ?? ""), "");
  const gh = fakeGh({
    "variable list --repo relomy/software_factory": [
      { name: "FACTORY_APP_CLIENT_ID", value: app.clientId },
      { name: "FACTORY_APP_SLUG", value: app.slug },
      { name: "FACTORY_APP_KEY_FILE", value: keyFile },
    ],
    [`repos/${repository}/commits/HEAD`]: { sha: "c0ffee1234567890" },
    [`repos/${repository}/git/trees/c0ffee1234567890`]: {
      tree:
        config === undefined
          ? [{ path: "README.md", type: "blob", sha: "b0" }]
          : [{ path: ".factory.json", type: "blob", sha: "b1" }],
    },
    [`repos/${repository}/git/blobs/b1`]: {
      encoding: "base64",
      content: Buffer.from(config ?? "").toString("base64"),
    },
    [`repos/${repository}/labels`]: () => [
      [...labels].map((name) => ({ name })),
    ],
    [`repos/${repository}/actions/secrets`]: () => [
      {
        total_count: secrets.size,
        secrets: [...secrets].map((name) => ({ name })),
      },
    ],
    "label create": write(labels),
    "secret set": write(secrets),
  });
  return { app, gh, fetch: app.fetch, home };
}

// The shared dispatch token file in the fixture's `HOME`, holding a value made up here: never a literal in a fixture.
export async function writeDispatchToken(home: string, mode = 0o600) {
  const value = `github_pat_${randomBytes(30).toString("base64url")}`;
  const directory = join(home, ".config", "software-factory");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "dispatch-token");
  await writeFile(file, `${value}\n`, { mode });
  await chmod(file, mode);
  return value;
}

// Forgets the calls made so far, so `assertNoWrites` judges only what comes next.
export function forgetCalls({ app, gh }: Awaited<ReturnType<typeof served>>) {
  gh.calls.splice(0);
  app.requests.splice(0);
}

// Every gh call is a read, and the App's only request that is not a GET is the token exchange, which writes nothing
// to the repository.
export function assertNoWrites({
  app,
  gh,
}: Awaited<ReturnType<typeof served>>) {
  for (const { args } of gh.calls) {
    assert.ok(
      ["api", "variable"].includes(args[0] ?? "") &&
        !args.some((arg) =>
          ["--method", "-X", "-f", "-F", "--field", "--input"].includes(arg)
        ) &&
        (args[0] !== "variable" || args[1] === "list"),
      `gh write: ${args.join(" ")}`
    );
  }
  for (const { method, path } of app.requests)
    assert.ok(
      method === "GET" ||
        /^\/app\/installations\/\d+\/access_tokens$/u.test(path),
      `App write: ${method} ${path}`
    );
}
