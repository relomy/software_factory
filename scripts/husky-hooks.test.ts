import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

// Pushing runs no repository hook (#437): CI is the gate. Husky still generates a pre-push shim on every
// `npm run setup`, so a checkout that held the old hook needs the shim to stay inert once the file is gone.
test("the repository tracks no pre-push hook", () => {
  const tracked = execFileSync("git", ["ls-files", ".husky"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    env: gitChildEnv(),
  })
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(
    tracked.filter((path) => path.endsWith("/pre-push")),
    [],
  );
});

test("husky's generated pre-push shim runs nothing when no pre-push hook is tracked", (t: TestContext) => {
  const scratch = mkdtempSync(join(tmpdir(), "husky-pre-push-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  createScratchRepo(scratch);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HUSKY;
  const generated = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import husky from ${JSON.stringify(import.meta.resolve("husky"))}; const failure = husky(".husky"); if (failure) { console.error(failure); process.exit(1); }`,
    ],
    { cwd: scratch, env: gitChildEnv(env), encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr);
  const shim = spawnSync(join(scratch, ".husky", "_", "pre-push"), [], {
    cwd: scratch,
    env: gitChildEnv(env),
    encoding: "utf8",
  });
  assert.equal(shim.status, 0, shim.stderr);
  assert.equal(shim.stdout + shim.stderr, "");
});
