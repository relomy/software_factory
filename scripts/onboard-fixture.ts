// Test-only: a Source repository as GitHub reports it to the onboarding command, over the gh fake and the GitHub App
// fake, and the assertion that the command wrote nothing.
import assert from "node:assert/strict";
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

interface Served {
  app?: FakeGithubAppOptions;
  config?: string | undefined;
  labels?: string[];
  secrets?: string[];
}

// By default fully onboarded. Secrets are listed by name only: GitHub never returns a secret's value.
export async function served(t: TestContext, options: Served = {}) {
  const app = fakeGithubApp(options.app ?? { installedOn: [repository] });
  const keyFile = await app.writeKey(await privateDirectory(t));
  const config = "config" in options ? options.config : VALID_CONFIG;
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
    [`repos/${repository}/labels`]: [
      (options.labels ?? REQUEST_LABELS).map((name) => ({ name })),
    ],
    [`repos/${repository}/actions/secrets`]: [
      {
        total_count: 1,
        secrets: (options.secrets ?? ["FACTORY_DISPATCH_TOKEN"]).map(
          (name) => ({ name })
        ),
      },
    ],
  });
  return { app, gh, fetch: app.fetch };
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
