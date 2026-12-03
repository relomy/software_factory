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
interface CruiseReport {
  summary: {
    violations: { rule: { name: string }; from: string; to: string }[];
  };
}

// One scratch repository holding `files` (path -> source), cruised the way
// `npm run boundaries` does. Returns the importers that broke `rule`, as
// `importer -> imported`; a cycle reports its first edge.
function violatingImporters(
  files: Record<string, string>,
  rule = "split-folder-is-private-to-its-parent"
): string[] {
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
        "json",
        "coordinator",
        "scripts",
      ],
      { cwd: repository, encoding: "utf8", timeout: commandDeadline }
    );
    assert.equal(result.error, undefined);
    // The JSON reporter exits 0 whatever it found; a crash prints no report.
    assert.equal(result.status, 0, result.stderr);
    const { violations } = (JSON.parse(result.stdout) as CruiseReport).summary;
    return violations
      .filter((violation) => violation.rule.name === rule)
      .map((violation) => `${violation.from} -> ${violation.to}`)
      .sort();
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
      "coordinator/explore.ts": importing("./publication/module.ts"),
      "coordinator/explore/module.ts": importing("../publication/module.ts"),
      "coordinator/activity.test.mjs": importing("./publication/module.ts"),
    }),
    [
      "coordinator/activity.test.mjs -> coordinator/publication/module.ts",
      "coordinator/explore.ts -> coordinator/publication/module.ts",
      "coordinator/explore/module.ts -> coordinator/publication/module.ts",
    ]
  );
});

const importingType = (specifier: string): string =>
  `import type { T } from ${JSON.stringify(specifier)};\nexport type U = T;\n`;

test("a runtime import cycle fails, in either folder and through three files", () => {
  assert.deepEqual(
    violatingImporters(
      {
        "coordinator/a.mjs": importing("./b.ts"),
        "coordinator/b.ts": importing("./a.mjs"),
        "scripts/c.ts": importing("./d.ts"),
        "scripts/d.ts": importing("./e.mjs"),
        "scripts/e.mjs": importing("./c.ts"),
      },
      "no-runtime-import-cycle"
    ),
    ["coordinator/a.mjs -> coordinator/b.ts", "scripts/c.ts -> scripts/d.ts"]
  );
});

test("a cycle through an `import type` edge passes, wherever the edge is", () => {
  assert.deepEqual(
    violatingImporters(
      {
        "coordinator/a.ts": importingType("./b.ts"),
        "coordinator/b.ts": importing("./a.ts"),
        "scripts/c.ts": importing("./d.ts"),
        "scripts/d.ts": importing("./e.ts"),
        "scripts/e.ts": importingType("./c.ts"),
      },
      "no-runtime-import-cycle"
    ),
    []
  );
});

test("coordinator may import only the shared test support from scripts", () => {
  assert.deepEqual(
    violatingImporters(
      {
        "scripts/tool.ts": leaf,
        "scripts/test-support/scratch.ts": leaf,
        "coordinator/engine.ts": importing("../scripts/tool.ts"),
        "coordinator/engine.test.ts": importing("../scripts/tool.ts"),
        "coordinator/engine-fixtures.ts": importing(
          "../scripts/test-support/scratch.ts"
        ),
        "coordinator/other.test.mjs": importing(
          "../scripts/test-support/scratch.ts"
        ),
        "scripts/consumer.ts": importing("./tool.ts"),
      },
      "coordinator-does-not-import-scripts"
    ),
    [
      "coordinator/engine.test.ts -> scripts/tool.ts",
      "coordinator/engine.ts -> scripts/tool.ts",
    ]
  );
});

const testOnlyFiles = [
  "coordinator/engine.test.ts",
  "coordinator/engine-fixtures.ts",
  "coordinator/activity-process-fixture.mjs",
  "coordinator/cli-fixture-identity.mjs",
  "coordinator/factory-config-fake.ts",
  "scripts/ratchet-fakes.ts",
  "coordinator/activity-repair-child.mjs",
  "coordinator/fixtures/explore.mjs",
  "scripts/fixtures/unit-test-hang.mjs",
  "scripts/test-support/scratch-git-repo.ts",
  "coordinator/test-git-env.mjs",
];

test("production code fails on each kind of test-only file, test-only files pass", () => {
  const files: Record<string, string> = {
    "coordinator/production.ts": testOnlyFiles
      .map((file) => importing(`../${file}`))
      .join(""),
    "coordinator/production-types.ts": importingType("./engine-fixtures.ts"),
  };
  for (const file of testOnlyFiles) files[file] = leaf;
  files["coordinator/fixtures/explore.mjs"] = importing(
    "../engine-fixtures.ts"
  );
  files["coordinator/other.test.ts"] = importing("./engine-fixtures.ts");
  assert.deepEqual(
    violatingImporters(files, "production-does-not-import-test-only-files"),
    [
      "coordinator/production-types.ts -> coordinator/engine-fixtures.ts",
      ...testOnlyFiles.map((file) => `coordinator/production.ts -> ${file}`),
    ].sort()
  );
});

test("the fixture phase runner and the test tooling are production code", () => {
  assert.deepEqual(
    violatingImporters(
      {
        "coordinator/fixture-runner.mjs": leaf,
        "coordinator/cli.ts": importing("./fixture-runner.mjs"),
        "scripts/test-inventory.ts": importing("./test-inventory-run.ts"),
        "scripts/test-inventory-run.ts": importing("./ratchet-fakes.ts"),
        "scripts/ratchet-fakes.ts": leaf,
      },
      "production-does-not-import-test-only-files"
    ),
    ["scripts/test-inventory-run.ts -> scripts/ratchet-fakes.ts"]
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
