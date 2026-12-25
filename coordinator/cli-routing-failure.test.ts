// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const taskId = "github-owner-repo-issue-1";
const saved = {
  taskId,
  status: "needs-human",
  reasonKind: "question",
  sourceAssociation: { repo: "owner/repo", issue: 1 },
  runRepository: { status: "initialized" },
  request: { comments: [] },
  diagnosticsRunIds: ["123e4567-e89b-12d3-a456-426614174000"],
  events: [
    {
      type: "diagnostics-linked",
      runId: "123e4567-e89b-12d3-a456-426614174000",
    },
  ],
};

for (const [kind, diagnostic, code] of [
  ["origin", /origin|remote/iu, "routing-input-unavailable"],
  ["read", /EISDIR/u, "unavailable-record"],
  ["parse", /JSON/u, "unavailable-record"],
  ["issue", /private-issue-diagnostic/u, "routing-input-unavailable"],
  ["main", /Cannot resolve main to a commit/u, "routing-input-unavailable"],
] as const)
  test(`routed CLI preserves the ${kind} error and writes one closed summary`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "factory-routing-failure-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    createScratchRepo(root);
    if (kind !== "origin")
      execFileSync(
        "git",
        ["remote", "add", "origin", "https://github.com/owner/repo.git"],
        { cwd: root },
      );
    const record = join(root, `${taskId}.json`);
    if (kind === "read") await mkdir(record);
    else
      await writeFile(
        record,
        kind === "parse" ? "private-invalid-json" : JSON.stringify(saved),
      );
    await writeFile(
      join(root, "gh"),
      kind === "main"
        ? `#!/bin/sh\ncase "$*" in\n*--paginate*) printf '%s\\n' '[[{"body":"New comment","user":{"login":"relomy"},"author_association":"OWNER"}]]';;\n*) printf '%s\\n' '{"title":"Task","html_url":"https://github.com/owner/repo/issues/1","user":{"login":"relomy"},"author_association":"OWNER"}';;\nesac\n`
        : "#!/bin/sh\necho private-issue-diagnostic >&2\nexit 2\n",
      { mode: 0o700 },
    );
    const summaryPath = join(root, "summary.md");
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "run",
        "--issue",
        "1",
        "--repo",
        root,
        "--state-dir",
        root,
        "--route-saved-state",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${root}${delimiter}${process.env.PATH}`,
          GITHUB_ACTIONS: "true",
          GITHUB_STEP_SUMMARY: summaryPath,
          FACTORY_ACTIONS_SUMMARY: "1",
        },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
    const summary = await readFile(summaryPath, "utf8");
    assert.equal(summary.match(/### Implementation request/gu)?.length, 1);
    assert.ok(summary.includes(`Route: refused: \`${code}\``), summary);
    assert.doesNotMatch(summary, /private-|EISDIR|Cannot resolve/u);
    assert.ok(!summary.includes(root));
  });
