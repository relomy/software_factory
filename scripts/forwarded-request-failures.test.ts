// A receiver GitHub call that fails names its operation, its HTTP status and GitHub's request ID, and no token.
// The fake GitHub is a `gh` executable behind the real runner and writer session: it fails the chosen call with gh's
// own wording and, under `GH_DEBUG=api`, gh's API debug log, which carries the request ID and the token's echo.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import { createGhRunner } from "../coordinator/gh.ts";
import { fakeGithubApp } from "../coordinator/github-app-fake.ts";
import { openWriterSession } from "../coordinator/writer-session.ts";
import { writerFixture } from "../coordinator/writer-session-fixtures.ts";
import { prepareForwardedRequest } from "./forwarded-request.ts";

// Answers the receiver's calls for issue or pull request 5 and fails `FAKE_FAIL_AT` with the chosen HTTP status.
const fakeGh = `
const [command, path = "", ...rest] = process.argv.slice(2);
const { FAKE_REPOSITORY: repository, FAKE_LABEL: label, FAKE_FAIL_AT: failAt, FAKE_REQUEST_ID: requestId, FAKE_STATUS: status } = process.env;
const issue = \`repos/\${repository}/issues/5\`;
const ref = { repo: { full_name: repository } };
const labeled = { id: 41, event: "labeled", created_at: "2026-12-04T00:00:00Z", actor: { login: "relomy" }, label: { name: label } };
const routes = {
  "read issue": [issue, JSON.stringify({ state: "open", labels: [{ name: label }], ...(label === "agent:review" ? { pull_request: {} } : {}) })],
  "read pull request": [\`repos/\${repository}/pulls/5\`, JSON.stringify({ head: ref, base: ref })],
  "read label events": [\`\${issue}/events\`, JSON.stringify([[labeled]])],
  "delete label": [\`\${issue}/labels/\${label}\`, ""],
};
const [operation, [, body]] = Object.entries(routes).find(([, [route]]) => route === path) ?? ["unexpected", [, ""]];
if (command !== "api" || operation === "unexpected" || (operation === "delete label") !== rest.includes("DELETE")) {
  process.stderr.write("unexpected call");
  process.exit(2);
}
if (operation !== failAt) {
  process.stdout.write(body);
  process.exit(0);
}
if (process.env.GH_DEBUG === "api")
  process.stderr.write(\`> GET /\${path} HTTP/1.1\\n> Authorization: token \${process.env.GH_TOKEN}\\n\\n< HTTP/1.1 \${status}\\n\${requestId ? \`< X-Github-Request-Id: \${requestId}\\n\` : ""}\\n{"message":"Resource not accessible by integration"}\\n\\n\`);
process.stdout.write('{"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com/rest"}');
process.stderr.write(\`gh: Request failed (HTTP \${status})\\n\`);
process.exit(1);
`;

async function failingRequest(
  t: TestContext,
  {
    repository,
    operation,
    failAt,
    requestId,
    status = 403,
  }: {
    repository: string;
    operation: string;
    failAt: string;
    requestId?: string;
    status?: number;
  },
) {
  const f = await writerFixture(t);
  const script = join(f.root, "gh");
  await writeFile(script, `#!${process.execPath}\n${fakeGh}`);
  await chmod(script, 0o700);
  const gh = createGhRunner({
    command: script,
    env: {
      FAKE_REPOSITORY: repository,
      FAKE_LABEL: `agent:${operation}`,
      FAKE_FAIL_AT: failAt,
      FAKE_REQUEST_ID: requestId ?? "",
      FAKE_STATUS: String(status),
    },
  });
  const app = fakeGithubApp({ installedOn: [repository] });
  const keyFile = await app.writeKey(f.privateDirectory);
  // A first request: the receiver creates the checkout under this home.
  const waits: number[] = [];
  const run = () =>
    prepareForwardedRequest(
      {
        NUMBER: "5",
        LABEL_EVENT_ID: "41",
        TARGET_REPO: repository,
        OPERATION: operation,
        HOME: join(f.root, "home"),
        FACTORY_CODEX_HOME: f.root,
        FORWARDED_APP_KEY_FILE: keyFile,
        FORWARDED_APP_CLIENT_ID: app.clientId,
        FORWARDED_APP_SLUG: app.slug,
      },
      (args, sessionOptions) =>
        openWriterSession(args, {
          ...sessionOptions,
          fetch: app.fetch,
          gh,
          stateDirectory: defaultStateDirectory(),
          wait: async (ms) => {
            waits.push(ms);
          },
        }),
      async () => {},
    );
  return {
    run,
    waits,
    secrets: () => [app.keyPem, ...app.tokens, ...app.jwts],
  };
}

test("a forwarded request DELETE that returns 503 is never replayed", async (t) => {
  const { run, waits } = await failingRequest(t, {
    repository: "relomy/dk_results",
    operation: "implement",
    failAt: "delete label",
    status: 503,
  });
  await assert.rejects(run, /HTTP status 503; gh delete label/u);
  assert.deepEqual(waits, []);
});

test("a forwarded request whose issue is missing (HTTP 404) still stops access with the session's message", async (t) => {
  const { run } = await failingRequest(t, {
    repository: "relomy/dk_results",
    operation: "implement",
    failAt: "read issue",
    status: 404,
  });
  await assert.rejects(
    run,
    /^(?:Error: )?Unattended GitHub access failed \(HTTP status 404; gh read issue/u,
  );
});

const receiverCalls = ["read issue", "read label events", "delete label"];
const paths: {
  name: string;
  repository: string;
  operation: string;
  failures: string[];
}[] = [
  {
    name: "Dashboard Implement",
    repository: "relomy/dk_dashboard",
    operation: "implement",
    failures: receiverCalls,
  },
  {
    name: "DK Results Implement",
    repository: "relomy/dk_results",
    operation: "implement",
    failures: receiverCalls,
  },
  {
    name: "DK Results Review",
    repository: "relomy/dk_results",
    operation: "review",
    failures: ["read pull request", ...receiverCalls],
  },
];
for (const { name: path, repository, operation, failures } of paths)
  for (const failAt of failures)
    test(`${path}: a failed ${failAt} names the operation, status and request ID, and no token`, async (t) => {
      const requestId = "C0DE:1A2B3C:4D5E6F:7A8B9C:6571A2B3";
      const { run, secrets } = await failingRequest(t, {
        repository,
        operation,
        failAt,
        requestId,
      });
      await assert.rejects(run, (error: Error) => {
        const method = failAt === "delete label" ? "DELETE" : "GET";
        assert.match(
          error.message,
          new RegExp(
            `^(?:Error: )?Unattended GitHub access failed \\(HTTP status 403; gh ${failAt}; request-id=${requestId}; ${method} repos/${repository}/[^;]+; message: Resource not accessible by integration; documentation: https://docs\\.github\\.com/rest\\); no further GitHub calls permitted$`,
            "u",
          ),
        );
        for (const secret of secrets())
          assert.ok(!`${error.stack}${JSON.stringify(error)}`.includes(secret));
        return true;
      });
    });

test("a failed receiver call without a GitHub request ID names its operation, status and GitHub's reason", async (t) => {
  const { run } = await failingRequest(t, {
    repository: "relomy/dk_results",
    operation: "review",
    failAt: "read pull request",
  });
  await assert.rejects(
    run,
    /^Error: Unattended GitHub access failed \(HTTP status 403; gh read pull request; GET repos\/relomy\/dk_results\/pulls\/5; message: Resource not accessible by integration; documentation: https:\/\/docs\.github\.com\/rest\); no further GitHub calls permitted$/u,
  );
});
