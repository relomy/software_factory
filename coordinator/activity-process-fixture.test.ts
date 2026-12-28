// The process fixture spawns its coordinator child by path, so it must work from a checkout whose path holds
// characters a file URL percent-encodes (#1165).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "../scripts/test-support/child-env.ts";

const DRIVER = `
import { withFixture } from "./coordinator/activity-process-fixture.ts";
await withFixture(async ({ start }) => {
  const { code, stderr } = await start("a", 7).done;
  process.stderr.write(stderr);
  process.exitCode = code ?? 1;
});
`;

test("the process fixture runs from a checkout path with a space and a ~", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owner~repo n-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = fileURLToPath(new URL("..", import.meta.url));
  await Promise.all(
    ["coordinator", "scripts", "package.json"].map((path) =>
      cp(join(checkout, path), join(root, path), {
        recursive: true,
        filter: (source) => !source.split(sep).includes("node_modules"),
      }),
    ),
  );
  await Promise.all(
    ["node_modules", join("coordinator", "node_modules")].map((modules) =>
      symlink(join(checkout, modules), join(root, modules)),
    ),
  );
  await writeFile(join(root, "driver.ts"), DRIVER);
  const run = spawnSync(process.execPath, [join(root, "driver.ts")], {
    env: childEnv(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stderr);
});
