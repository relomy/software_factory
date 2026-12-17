// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import { gitChildEnv } from "./git-env.ts";
import { gitFailureReason } from "./push-output.ts";
import { appFixture } from "./writer-session-fixtures.ts";

const runGit = promisify(execFile);

for (const [operation, ...refs] of [
  ["push", "HEAD:refs/heads/main"],
  ["ls-remote"],
  ["fetch", "refs/heads/main"],
] as const)
  test(`real unattended Git diagnoses an expired App token on ${operation} after a loopback 401`, async (t) => {
    const fixture = await appFixture(t, {
      installedOn: ["example/fixture"],
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const { gitAccess: access } = await fixture.access();
    assert.ok(access);
    const requests: boolean[] = [];
    const server = createServer((req, res) => {
      requests.push(
        req.headers.authorization ===
          access.env.GIT_CONFIG_VALUE_2!.slice("Authorization: ".length),
      );
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' });
      res.end();
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const env = {
      ...gitChildEnv(),
      ...access.env,
      GIT_CONFIG_KEY_2: `http.${endpoint}/.extraHeader`,
    };
    const args = [operation, endpoint, ...refs];
    await assert.rejects(
      runGit("git", args, {
        cwd: fixture.repo,
        env,
        encoding: "buffer",
        timeout: 5000,
      }),
      (error: unknown) => {
        assert.ok(error && typeof error === "object" && "stderr" in error);
        assert.ok(Buffer.isBuffer(error.stderr));
        assert.ok(requests.length > 0 && requests.every(Boolean));
        const stderr = error.stderr.toString("utf8");
        assert.match(stderr, /unable to read askpass response/u);
        assert.match(
          stderr,
          /could not read Username.*terminal prompts disabled/u,
        );
        const reason = gitFailureReason(error);
        assert.equal(reason, "HTTP credential rejection", stderr);
        assert.match(
          access.reject(reason).message,
          /installation token expired/u,
        );
        return true;
      },
    );
  });
