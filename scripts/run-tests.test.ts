import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";

const runner = fileURLToPath(new URL("./run-tests.ts", import.meta.url));

test("the npm test child gets no provider credentials or overrides from the parent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "run-tests-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dump = join(root, "env.json");
  const fakeNpm = join(root, "fake-npm.mjs");
  writeFileSync(
    fakeNpm,
    `import { writeFileSync } from "node:fs";
writeFileSync(process.env.ENV_DUMP, JSON.stringify(Object.keys(process.env)));
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_DUMP: dump,
    npm_execpath: fakeNpm,
  };
  delete env.NODE_TEST_CONTEXT;
  for (const name of DISALLOWED_PROVIDER_ENV) env[name] = "0";
  const result = spawnSync(process.execPath, [runner], {
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const names = JSON.parse(readFileSync(dump, "utf8")) as string[];
  assert.deepEqual(
    DISALLOWED_PROVIDER_ENV.filter((name) => names.includes(name)),
    [],
  );
});
