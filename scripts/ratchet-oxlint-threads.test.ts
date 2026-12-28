// `RATCHET_OXLINT_THREADS` reaches the real oxlint command line through
// `ratchet-cli.ts`, and a run without it passes oxlint no thread argument, which
// is what `npm run lint`, the pre-commit hook and CI do. A stub oxlint records
// its arguments.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fixture,
  withoutBaseVariables,
} from "./test-support/ratchet-rule-fixture.ts";

function oxlintArguments(t: TestContext, threads: string | undefined) {
  const { cwd } = fixture(t);
  // The fixture links the real node_modules; the stub replaces the link, not its target.
  rmSync(join(cwd, "node_modules"));
  mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });
  const log = join(cwd, "oxlint-arguments.json");
  const stub = join(cwd, "node_modules", ".bin", "oxlint");
  writeFileSync(
    stub,
    `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' ${JSON.stringify(log)} "$@"\necho '{"diagnostics":[]}'\n`,
  );
  chmodSync(stub, 0o755);
  const env = withoutBaseVariables();
  delete env.RATCHET_OXLINT_THREADS;
  if (threads !== undefined) env.RATCHET_OXLINT_THREADS = threads;
  const result = spawnSync(
    process.execPath,
    ["scripts/ratchet-cli.ts", "--report"],
    { cwd, encoding: "utf8", env },
  );
  return { result, args: JSON.parse(readFileSync(log, "utf8")) as string[] };
}

test("the ratchet CLI passes --threads to oxlint when RATCHET_OXLINT_THREADS is set", (t) => {
  const { result, args } = oxlintArguments(t, "1");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(args.slice(-2), ["--threads", "1"]);
});

test("the ratchet CLI passes oxlint no thread argument by default", (t) => {
  const { result, args } = oxlintArguments(t, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(args.includes("--threads"), false, args.join(" "));
});
