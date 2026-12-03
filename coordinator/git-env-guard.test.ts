import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A git child that inherits GIT_DIR and friends from a git hook acts on the
// hook's repository. Source must spawn git with gitChildEnv(); tests must scrub
// the process env through test-git-env.mjs (or import git-env.mjs directly).
// Both .mjs and .ts files are scanned.

const here = dirname(fileURLToPath(import.meta.url));
const SPAWN_CALL =
  /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync)\(/gu;
const MENTIONS_GIT = /\bgit\b|"git"|gitToolPath/u;

const SOURCE_FILE = /\.(mjs|ts)$/u;
const TEST_FILE = /\.test\.(mjs|ts)$/u;
const GIT_ENV_MODULE = /^(test-)?git-env\.(mjs|ts)$/u;

function sourceFiles() {
  return readdirSync(here)
    .filter((name) => SOURCE_FILE.test(name))
    .filter((name) => name !== "git-env-guard.test.ts");
}

// Text of a call from its opening parenthesis to the matching close.
function callText(source: string, openIndex: number) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return source.slice(openIndex);
}

function gitSpawnCalls(source: string) {
  const calls: string[] = [];
  for (const match of source.matchAll(SPAWN_CALL)) {
    // `.exec(` on sandboxes, regexes and `this.exec` wrappers is not a process spawn.
    if (source[match.index - 1] === ".") continue;
    const text = callText(source, match.index + match[0].length - 1);
    if (MENTIONS_GIT.test(text)) calls.push(text);
  }
  return calls;
}

test("coordinator source spawns git only with the shared git-env helper", () => {
  const offenders = [];
  for (const name of sourceFiles().filter((file) => !TEST_FILE.test(file))) {
    if (GIT_ENV_MODULE.test(name)) continue;
    const calls = gitSpawnCalls(readFileSync(join(here, name), "utf8"));
    for (const text of calls) {
      if (!text.includes("gitChildEnv("))
        offenders.push(`${name}: ${text.slice(0, 80)}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("coordinator tests that spawn git scrub git's repository env first", () => {
  const offenders = [];
  for (const name of sourceFiles().filter((file) => TEST_FILE.test(file))) {
    const source = readFileSync(join(here, name), "utf8");
    if (gitSpawnCalls(source).length === 0) continue;
    const scrubbed =
      /import\s+"\.\/test-git-env\.(mjs|ts)"|from\s+"\.\/git-env\.(mjs|ts)"/u.test(
        source
      );
    if (!scrubbed) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});
