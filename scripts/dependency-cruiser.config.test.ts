import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { hangBounds } from "./hang-bounds.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";
import { splitFolders, unparsableFiles } from "./dependency-cruiser.config.ts";

const { commandDeadline } = hangBounds();

const configPath = fileURLToPath(
  new URL("./dependency-cruiser.config.ts", import.meta.url)
);
const cruiser = fileURLToPath(
  new URL(
    "../node_modules/dependency-cruiser/bin/dependency-cruiser.mjs",
    import.meta.url
  )
);
const ruleName = "split-folder-is-private-to-its-parent";

// One scratch repository holding `files` (path -> source), cruised the way
// `npm run boundaries` does. Returns the importers that broke the rule.
function violatingImporters(files: Record<string, string>): string[] {
  const root = mkdtempSync(join(tmpdir(), "split-folder-boundary-"));
  try {
    const repository = createScratchRepo(join(root, "repository"));
    writeFileSync(
      join(repository, "tsconfig.scripts.json"),
      JSON.stringify({ compilerOptions: { allowImportingTsExtensions: true } })
    );
    for (const directory of ["coordinator", "scripts"]) {
      mkdirSync(join(repository, directory));
    }
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), source);
    }
    const result = spawnSync(
      process.execPath,
      [
        cruiser,
        "--config",
        configPath,
        "--output-type",
        "err",
        "coordinator",
        "scripts",
      ],
      { cwd: repository, encoding: "utf8", timeout: commandDeadline }
    );
    assert.equal(result.error, undefined);
    const violations = [
      ...result.stdout.matchAll(/^ {2}error ([^:]+): (.+) → (.+)$/gm),
    ]
      .filter((match) => match[1] === ruleName)
      .map((match) => `${match[2]} -> ${match[3]}`);
    assert.equal(
      result.status,
      violations.length,
      result.stdout + result.stderr
    );
    return violations.sort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const importing = (specifier: string): string =>
  `import ${JSON.stringify(specifier)};\n`;
const leaf = "export {};\n";

test("the five split folders are the ones the issue names", () => {
  assert.deepEqual(splitFolders, [
    "coordinator/sandcastle-runner",
    "coordinator/publication",
    "coordinator/explore",
    "coordinator/activity",
    "scripts/mutation",
  ]);
});

test("a repository without the split folders passes", () => {
  assert.deepEqual(
    violatingImporters({
      "coordinator/publication.mjs": leaf,
      "coordinator/other.mjs": importing("./publication.mjs"),
    }),
    []
  );
});

for (const folder of splitFolders) {
  const name = basename(folder);
  const parentDirectory = dirname(folder);
  const target = `${folder}/module.ts`;
  const targetFromParent = `./${name}/module.ts`;

  test(`${folder}: the parent file, its tests and the folder itself may import it`, () => {
    assert.deepEqual(
      violatingImporters({
        [target]: importing("./sibling.mjs"),
        [`${folder}/sibling.mjs`]: leaf,
        [`${parentDirectory}/${name}.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/${name}.test.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/${name}-extra.test.ts`]:
          importing(targetFromParent),
      }),
      []
    );
  });

  test(`${folder}: the parent's TypeScript file may import it`, () => {
    assert.deepEqual(
      violatingImporters({
        [target]: leaf,
        [`${parentDirectory}/${name}.ts`]: importing(targetFromParent),
      }),
      []
    );
  });

  test(`${folder}: another file fails whether it is JavaScript or TypeScript`, () => {
    assert.deepEqual(
      violatingImporters({
        [target]: leaf,
        [`${parentDirectory}/${name}.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/stranger.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/stranger.ts`]: importing(targetFromParent),
        [`${parentDirectory}/${name}-helper.mjs`]: importing(targetFromParent),
      }),
      [
        `${parentDirectory}/${name}-helper.mjs -> ${target}`,
        `${parentDirectory}/stranger.mjs -> ${target}`,
        `${parentDirectory}/stranger.ts -> ${target}`,
      ]
    );
  });
}

test("another split folder's parent and files fail, and so do a test of another parent", () => {
  assert.deepEqual(
    violatingImporters({
      "coordinator/publication/module.ts": leaf,
      "coordinator/explore.mjs": importing("./publication/module.ts"),
      "coordinator/explore/module.ts": importing("../publication/module.ts"),
      "coordinator/activity.test.mjs": importing("./publication/module.ts"),
    }),
    [
      "coordinator/activity.test.mjs -> coordinator/publication/module.ts",
      "coordinator/explore.mjs -> coordinator/publication/module.ts",
      "coordinator/explore/module.ts -> coordinator/publication/module.ts",
    ]
  );
});

test("each file the cruise skips still has a `using` declaration", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const file of unparsableFiles) {
    assert.match(
      readFileSync(join(root, file), "utf8"),
      /^\s*(?:await )?using\s+\w+\s*=/m,
      `${file} no longer needs to be skipped`
    );
  }
});
