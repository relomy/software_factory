// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { createGitPublisher } from "./publication.ts";
import { fixture } from "./publication-validation-fixtures.ts";
import { uvFetchDiagnostic } from "./uv-fetch-fixture.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// An opaque token: no prefix pattern matches it, so only the session's secrets can redact it.
const TOKEN = "opaque-fixture-writer-token";

for (const mode of ["github-app", "explicit-credential"] as const) {
  const session = fakeWriterSession({ mode, token: TOKEN });
  const secrets = session.secrets();

  async function publication(t: Parameters<typeof fixture>[0]) {
    const f = await fixture(t);
    const diagnosticsDirectory = join(f.root, "diagnostics");
    const publisher = createGitPublisher({
      repositoryPath: f.source,
      repo: undefined,
      access: undefined,
      diagnosticsDirectory,
      secrets: session.secrets,
    });
    return {
      ...f,
      diagnosticsDirectory,
      publish: (setupCommands: string[]) =>
        publisher.publishBranch({
          branch: "factory/issue-8",
          commit: f.commitInRun(),
          startingCommit: f.startingCommit,
          runRepository: f.runRepository,
          setupCommands,
        }),
    };
  }

  test(`a hook tail holding each secret of a ${mode} session is redacted`, async (t) => {
    const f = await publication(t);
    await writeFile(
      join(f.repo, ".git", "hooks", "pre-push"),
      `#!/bin/sh\n${secrets.map((secret) => `echo 'leak: ${secret}' >&2`).join("\n")}\nexit 1\n`,
      { mode: 0o700 },
    );
    await assert.rejects(f.publish([]), /pre-push hook exited/u);
    const output = await readFile(
      join(f.diagnosticsDirectory, "push-hook-output-tail.log"),
      "utf8",
    );
    assert.match(output, /leak: \[REDACTED\]/u);
    for (const secret of secrets) assert.ok(!output.includes(secret), secret);
  });

  test(`a setup output holding each secret of a ${mode} session is redacted`, async (t) => {
    const f = await publication(t);
    await writeFile(
      join(f.repo, "fail-setup.mjs"),
      `${secrets.map((secret) => `console.error(${JSON.stringify(`leak: ${secret}`)});`).join("\n")}
console.error(${JSON.stringify(uvFetchDiagnostic("https://github.com/example/dependency.git"))});
process.exit(3);
`,
    );
    git(f.repo, "add", "fail-setup.mjs");
    await assert.rejects(f.publish(["node fail-setup.mjs"]), /Setup command/u);
    const output = await readFile(
      join(f.diagnosticsDirectory, "publication-setup-output-tail.log"),
      "utf8",
    );
    assert.match(output, /leak: \[REDACTED\]/u);
    for (const secret of secrets) assert.ok(!output.includes(secret), secret);
  });
}
