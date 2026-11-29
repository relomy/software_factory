// A run that asks for no Mach grant gets the profile unpatched Sandcastle would give it. The test removes the patch
// from a copy of the installed module, checks that copy against the published file, and builds both profiles. It
// needs no Seatbelt, so it runs wherever the patch is applied.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  installedSeatbelt,
  unpatchedSkipReason,
} from "./seatbelt-mach-fixtures.ts";

// `dist/sandboxes/seatbelt.js` of the @ai-hero/sandcastle@0.14.0 tarball whose integrity the lockfile pins.
const PUBLISHED_SHA256 =
  "d9668e3fe22d651c0474d5cebad43f35dc14af8ea1792deb75eab588126e0159";
const MODULE = "node_modules/@ai-hero/sandcastle/dist/sandboxes/seatbelt.js";

interface PolicyInput {
  readableRoots: string[];
  writableRoots: string[];
  protectedPaths: string[];
  hostHome: string;
  machServicePrefixes?: string[];
}
type BuildPolicy = (input: PolicyInput) => {
  profile: string;
  params: [string, string][];
};

// The profile builder is not exported, so it is loaded from its stretch of the module's source.
async function policyBuilder(source: string, path: string) {
  const start = source.indexOf("var SYSTEM_READ_ROOTS");
  const end = source.indexOf("// src/seatbeltSandbox.ts");
  assert.ok(start > 0 && end > start, "the profile builder was not found");
  await writeFile(
    path,
    `import { posix } from "node:path";\n${source.slice(start, end)}\nexport { buildSeatbeltPolicy };\n`
  );
  const loaded = (await import(pathToFileURL(path).href)) as {
    buildSeatbeltPolicy: BuildPolicy;
  };
  return loaded.buildSeatbeltPolicy;
}

const INPUT: PolicyInput = {
  readableRoots: ["/usr", "/task/tools"],
  writableRoots: ["/task/runtime", "/task/worktree"],
  protectedPaths: ["/task/tools", "/task/worktree/.git/HEAD"],
  hostHome: "/Users/someone",
};

test(
  "with no Mach service prefix the profile is byte-identical to unpatched Sandcastle's, and a prefix adds one rule",
  { skip: unpatchedSkipReason() },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "factory-profile-identity-"));
    try {
      const copy = join(root, MODULE);
      await mkdir(join(copy, ".."), { recursive: true });
      await copyFile(installedSeatbelt, copy);
      execFileSync(
        "git",
        [
          "apply",
          "--reverse",
          `--include=${MODULE}`,
          fileURLToPath(
            new URL("patches/@ai-hero+sandcastle+0.14.0.patch", import.meta.url)
          ),
        ],
        { cwd: root }
      );
      const unpatched = await readFile(copy, "utf8");
      assert.equal(
        createHash("sha256").update(unpatched).digest("hex"),
        PUBLISHED_SHA256
      );
      const published = await policyBuilder(
        unpatched,
        join(root, "published.mjs")
      );
      const patched = await policyBuilder(
        await readFile(installedSeatbelt, "utf8"),
        join(root, "patched.mjs")
      );

      const expected = published(INPUT);
      // The provider passes an empty list when a caller gives none.
      for (const input of [INPUT, { ...INPUT, machServicePrefixes: [] }])
        assert.deepEqual(patched(input), expected);

      const granted = patched({
        ...INPUT,
        machServicePrefixes: [
          "org.chromium.Chromium.MachPortRendezvousServer.",
        ],
      });
      const rule =
        '(allow mach-register mach-lookup (global-name-prefix "org.chromium.Chromium.MachPortRendezvousServer."))';
      const deny = '(deny mach-lookup (xpc-service-name-prefix ""))';
      assert.equal(
        granted.profile,
        expected.profile.replace(`${deny}\n`, `${deny}\n${rule}\n`)
      );
      assert.deepEqual(granted.params, expected.params);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
