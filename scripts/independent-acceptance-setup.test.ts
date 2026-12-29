// What the independent-run acceptance gate does with the `setup` its source checkout's `.factory.json` lists: a
// `setup` that is not a list of strings fails the gate before anything runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "./test-support/child-env.ts";

const script = fileURLToPath(
  new URL("./independent-acceptance.ts", import.meta.url),
);

async function gate(t: test.TestContext, factoryConfig: unknown) {
  const source = await mkdtemp(join(tmpdir(), "acceptance-setup-"));
  t.after(() => rm(source, { recursive: true, force: true }));
  await writeFile(join(source, ".factory.json"), JSON.stringify(factoryConfig));
  return spawnSync(process.execPath, [script, source], {
    encoding: "utf8",
    env: childEnv(),
  });
}

for (const [name, setup] of [
  ["text", "pnpm install"],
  ["null", null],
  ["an object", { command: "pnpm install" }],
  ["a list with a number in it", ["pnpm install", 3]],
] as const)
  test(`a setup that is ${name} fails the gate`, async (t) => {
    const result = await gate(t, { setup });
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /Independent run acceptance FAILED: \.factory\.json `setup` must be a list of strings/u,
    );
  });

for (const [name, config] of [
  ["no setup", {}],
  ["a list of commands", { setup: ["pnpm install"] }],
] as const)
  test(`${name} passes the setup check, so the gate fails only later, on the checkout`, async (t) => {
    const result = await gate(t, config);
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /must be a list of strings/u);
  });
