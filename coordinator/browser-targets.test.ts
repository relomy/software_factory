// The browser validation allowlist: which repositories have it, and which changed paths require screenshots.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostGit } from "./host-git.ts";
import {
  browserValidationTarget,
  visualEvidenceRequirement,
} from "./browser-review-runner.ts";

async function checkoutOf(origin: string) {
  const path = await mkdtemp(join(tmpdir(), "browser-targets-"));
  hostGit(path, "init", "--quiet");
  hostGit(path, "remote", "add", "origin", origin);
  return path;
}

test("a checkout whose origin is relomy/factory_ops gets its fixture-only dashboard server", async () => {
  const path = await checkoutOf("https://github.com/relomy/factory_ops.git");
  try {
    const target = browserValidationTarget({ repositoryPath: path });
    assert.equal(target?.repository, "relomy/factory_ops");
    assert.equal(
      target?.fixture,
      "Dashboard fixture server (npm run dashboard:fixture)",
    );
    assert.equal(target?.serverCommand, "node tools/dashboard-fixture.ts");
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test("a checkout whose origin is relomy/nba_sheet gets its Vite server on the synthetic slate", async () => {
  const path = await checkoutOf("https://github.com/relomy/nba_sheet.git");
  try {
    const target = browserValidationTarget({ repositoryPath: path });
    assert.equal(target?.repository, "relomy/nba_sheet");
    assert.equal(
      target?.fixture,
      "nba_sheet synthetic example slate (Vite dev server, /api answers 404)",
    );
    assert.equal(
      target?.serverCommand,
      "node node_modules/vite/bin/vite.js --host 127.0.0.1",
    );
    assert.deepEqual(target?.uiPaths, [
      "web/src/",
      "web/public/",
      "web/fixtures/synthetic-example-snapshot.json",
      "index.html",
      "vite.config.ts",
    ]);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test("every allowlisted UI path is a directory or a filename prefix, or names one file", async () => {
  const origins = [
    "https://github.com/relomy/nba_sheet.git",
    "https://github.com/relomy/FantasyFootballTracker.git",
    "https://github.com/relomy/factory_ops.git",
    "https://github.com/relomy/dk_dashboard.git",
  ];
  const paths = await Promise.all(origins.map(checkoutOf));
  try {
    for (const path of paths) {
      const target = browserValidationTarget({ repositoryPath: path });
      assert.ok(target, path);
      for (const uiPath of target.uiPaths) {
        assert.doesNotMatch(uiPath.slice(0, -1), /\*/u, uiPath);
      }
    }
  } finally {
    await Promise.all(
      paths.map((path) => rm(path, { recursive: true, force: true })),
    );
  }
});

test("a factory_ops change under the dashboard's paths requires screenshots, and one elsewhere does not", async () => {
  const path = await checkoutOf("https://github.com/relomy/factory_ops.git");
  try {
    const target = browserValidationTarget({ repositoryPath: path });
    const matched = (...changed: string[]) =>
      visualEvidenceRequirement(target ?? {}, changed).matchedPaths;
    assert.deepEqual(
      matched(
        "scripts/dashboard.ts",
        "scripts/dashboard-server.ts",
        "scripts/run-drilldown.ts",
        "scripts/transcript.ts",
        "dashboard/index.html",
        "dashboard/src/app.tsx",
        "tools/dashboard-fixture.ts",
        "tools/dashboard-shots.ts",
        "tools/fixtures/dashboard/runs/a.json",
      ),
      [
        "scripts/dashboard.ts",
        "scripts/dashboard-server.ts",
        "scripts/run-drilldown.ts",
        "scripts/transcript.ts",
        "dashboard/index.html",
        "dashboard/src/app.tsx",
        "tools/dashboard-fixture.ts",
        "tools/dashboard-shots.ts",
        "tools/fixtures/dashboard/runs/a.json",
      ],
    );
    assert.deepEqual(
      matched(
        "scripts/other.ts",
        "src/index.ts",
        "README.md",
        "dashboards.md",
        "tools/other.ts",
      ),
      [],
    );
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});
