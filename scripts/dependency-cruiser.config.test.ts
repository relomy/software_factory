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
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cruise } from "dependency-cruiser";
import type { ICruiseResult } from "dependency-cruiser";
import extractDepcruiseConfig from "dependency-cruiser/config-utl/extract-depcruise-config";
import extractTSConfig from "dependency-cruiser/config-utl/extract-ts-config";
import { hangBounds } from "./hang-bounds.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";
import { splitFolders, unparsableFiles } from "./dependency-cruiser.config.ts";

const { commandDeadline } = hangBounds();

const configPath = fileURLToPath(
  new URL("./dependency-cruiser.config.ts", import.meta.url),
);
const cruiser = fileURLToPath(
  new URL(
    "../node_modules/dependency-cruiser/bin/dependency-cruiser.mjs",
    import.meta.url,
  ),
);

// One scratch repository holding `files` (path -> source). Calls `use` with its
// path, then removes it.
async function withScratchRepository<T>(
  files: Record<string, string>,
  use: (repository: string) => T | Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "split-folder-boundary-"));
  try {
    const repository = createScratchRepo(join(root, "repository"));
    writeFileSync(
      join(repository, "tsconfig.scripts.json"),
      JSON.stringify({ compilerOptions: { allowImportingTsExtensions: true } }),
    );
    for (const directory of ["coordinator", "scripts"]) {
      mkdirSync(join(repository, directory));
    }
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), source);
    }
    return await use(repository);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Cruises `coordinator` and `scripts` in `repository` in this process, the way
// the `dependency-cruiser` CLI does: the rule set is loaded from the config
// file, `validate` is on, and the tsconfig the rule set names is read from the
// working directory. The CLI is a thin wrapper over this call, and the one
// real invocation below proves the wiring around it. The working directory is
// process-wide, so the tests in this file must run one at a time.
async function cruiseRepository(repository: string) {
  const before = process.cwd();
  process.chdir(repository);
  try {
    const ruleSet = await extractDepcruiseConfig(configPath);
    const tsConfig = extractTSConfig(
      ruleSet.options?.tsConfig?.fileName ?? "tsconfig.json",
    );
    const { output } = await cruise(
      ["coordinator", "scripts"],
      { validate: true, ruleSet },
      {},
      { tsConfig },
    );
    return (output as ICruiseResult).summary.violations;
  } finally {
    process.chdir(before);
  }
}

// One scratch repository holding `files` (path -> source), cruised in process
// as `npm run boundaries` does. Returns the importers that broke `rule`, as
// `importer -> imported`.
async function violatingImporters(
  files: Record<string, string>,
  rule = "split-folder-is-private-to-its-parent",
): Promise<string[]> {
  const violations = await withScratchRepository(files, cruiseRepository);
  return violations
    .filter((violation) => violation.rule.name === rule)
    .map((violation) => `${violation.from} -> ${violation.to}`)
    .sort();
}

const importing = (specifier: string): string =>
  `import ${JSON.stringify(specifier)};\n`;
const leaf = "export {};\n";
// `importer` importing the repository path `path`, by a relative specifier.
const importingPath = (importer: string, path: string): string => {
  const specifier = relative(dirname(importer), path);
  return importing(specifier.startsWith(".") ? specifier : `./${specifier}`);
};

test("a repository without the split folders passes", async () => {
  assert.deepEqual(
    await violatingImporters({
      "coordinator/publication.mjs": leaf,
      "coordinator/other.mjs": importing("./publication.mjs"),
    }),
    [],
  );
});

// #626: report's modules move to `coordinator/report/`. `report-fixtures.ts`
// is not the parent, nor is `run-report-summary.ts`; a test is not either (#1057).
test("coordinator/report: only report.ts and the folder may import its modules", async () => {
  const module = "./report/issue-reporter.ts";
  assert.deepEqual(
    await violatingImporters({
      "coordinator/report/issue-reporter.ts": leaf,
      "coordinator/report.ts": importing(module),
      "coordinator/report-sections.test.mjs": importing(module),
      "coordinator/report-fixtures.ts": importing(module),
      "coordinator/run-report-summary.ts": importing(module),
    }),
    [
      "coordinator/report-fixtures.ts -> coordinator/report/issue-reporter.ts",
      "coordinator/report-sections.test.mjs -> coordinator/report/issue-reporter.ts",
      "coordinator/run-report-summary.ts -> coordinator/report/issue-reporter.ts",
    ],
  );
});

for (const folder of splitFolders) {
  const name = basename(folder);
  const parentDirectory = dirname(folder);
  const target = `${folder}/module.ts`;
  const targetFromParent = `./${name}/module.ts`;

  test(`${folder}: the parent file and the folder itself may import it`, async () => {
    assert.deepEqual(
      await violatingImporters({
        [target]: importing("./sibling.mjs"),
        [`${folder}/sibling.mjs`]: leaf,
        [`${parentDirectory}/${name}.mjs`]: importing(targetFromParent),
      }),
      [],
    );
  });

  // A test goes through the parent's interface, so a refactor inside the
  // folder cannot break it (#1057).
  test(`${folder}: the parent's tests fail, whether named for the parent or beside it`, async () => {
    const tests = [
      `${parentDirectory}/${name}.test.mjs`,
      `${parentDirectory}/${name}.test.ts`,
      `${parentDirectory}/${name}-extra.test.ts`,
    ];
    assert.deepEqual(
      await violatingImporters({
        [target]: leaf,
        ...Object.fromEntries(
          tests.map((file) => [file, importing(targetFromParent)]),
        ),
      }),
      tests.map((file) => `${file} -> ${target}`).sort(),
    );
  });

  test(`${folder}: the parent's TypeScript file may import it`, async () => {
    assert.deepEqual(
      await violatingImporters({
        [target]: leaf,
        [`${parentDirectory}/${name}.ts`]: importing(targetFromParent),
      }),
      [],
    );
  });

  test(`${folder}: another file fails whether it is JavaScript or TypeScript`, async () => {
    assert.deepEqual(
      await violatingImporters({
        [target]: leaf,
        [`${parentDirectory}/${name}.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/stranger.mjs`]: importing(targetFromParent),
        [`${parentDirectory}/stranger.ts`]: importing(targetFromParent),
        [`${parentDirectory}/${name}-helper.mjs`]: importing(targetFromParent),
      }),
      // `violatingImporters` sorts its result, so the expected list is sorted too.
      [
        `${parentDirectory}/${name}-helper.mjs -> ${target}`,
        `${parentDirectory}/stranger.mjs -> ${target}`,
        `${parentDirectory}/stranger.ts -> ${target}`,
      ].sort(),
    );
  });

  // An `<other>-extra.test.mjs` file is a test of another folder's parent,
  // never of this one (#626).
  test(`${folder}: another split folder's parent, files and tests fail`, async () => {
    const importers = splitFolders
      .filter((other) => other !== folder)
      .flatMap((other) => [
        `${other}.ts`,
        `${other}/module.ts`,
        `${other}.test.mjs`,
        `${other}-extra.test.mjs`,
      ]);
    const files: Record<string, string> = { [target]: leaf };
    for (const importer of importers) {
      files[importer] = importingPath(importer, target);
    }
    assert.deepEqual(
      await violatingImporters(files),
      importers.map((importer) => `${importer} -> ${target}`).sort(),
    );
  });
}

const importingType = (specifier: string): string =>
  `import type { T } from ${JSON.stringify(specifier)};\nexport type U = T;\n`;

test("coordinator may import only the shared test support from scripts", async () => {
  assert.deepEqual(
    await violatingImporters(
      {
        "scripts/tool.ts": leaf,
        "scripts/test-support/scratch.ts": leaf,
        "coordinator/engine.ts": importing("../scripts/tool.ts"),
        "coordinator/engine.test.ts": importing("../scripts/tool.ts"),
        "coordinator/engine-fixtures.ts": importing(
          "../scripts/test-support/scratch.ts",
        ),
        "coordinator/other.test.mjs": importing(
          "../scripts/test-support/scratch.ts",
        ),
        "scripts/consumer.ts": importing("./tool.ts"),
      },
      "coordinator-does-not-import-scripts",
    ),
    [
      "coordinator/engine.test.ts -> scripts/tool.ts",
      "coordinator/engine.ts -> scripts/tool.ts",
    ],
  );
});

const testOnlyFiles = [
  "coordinator/engine.test.ts",
  "coordinator/engine-fixtures.ts",
  "coordinator/activity-process-fixture.ts",
  "coordinator/cli-fixture-identity.ts",
  "coordinator/factory-config-fake.ts",
  "scripts/ratchet-fakes.ts",
  "coordinator/agent-phase-harness.ts",
  "coordinator/explore-activity-child.mjs",
  "coordinator/fixtures/explore.mjs",
  "scripts/fixtures/unit-test-hang.ts",
  "scripts/test-support/scratch-git-repo.ts",
  "coordinator/test-git-env.ts",
];

test("production code fails on each kind of test-only file, test-only files pass", async () => {
  const files: Record<string, string> = {
    "coordinator/production.ts": testOnlyFiles
      .map((file) => importing(`../${file}`))
      .join(""),
    "coordinator/production-types.ts": importingType("./engine-fixtures.ts"),
  };
  for (const file of testOnlyFiles) files[file] = leaf;
  files["coordinator/fixtures/explore.mjs"] = importing(
    "../engine-fixtures.ts",
  );
  files["coordinator/other.test.ts"] = importing("./engine-fixtures.ts");
  assert.deepEqual(
    await violatingImporters(
      files,
      "production-does-not-import-test-only-files",
    ),
    [
      "coordinator/production-types.ts -> coordinator/engine-fixtures.ts",
      ...testOnlyFiles.map((file) => `coordinator/production.ts -> ${file}`),
    ].sort(),
  );
});

test("the fixture phase runner and the test tooling are production code", async () => {
  assert.deepEqual(
    await violatingImporters(
      {
        "coordinator/fixture-runner.ts": leaf,
        "coordinator/cli.ts": importing("./fixture-runner.ts"),
        "scripts/test-inventory.ts": importing("./test-inventory-run.ts"),
        "scripts/test-inventory-run.ts": importing("./ratchet-fakes.ts"),
        "scripts/ratchet-fakes.ts": leaf,
      },
      "production-does-not-import-test-only-files",
    ),
    ["scripts/test-inventory-run.ts -> scripts/ratchet-fakes.ts"],
  );
});

test("each file the cruise skips still has a `using` declaration", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const file of unparsableFiles) {
    assert.match(
      readFileSync(join(root, file), "utf8"),
      /^\s*(?:await )?using\s+\w+\s*=/m,
      `${file} no longer needs to be skipped`,
    );
  }
});

// The one real invocation: the argument list of the `boundaries` script in
// package.json, run as a process. It proves what the in-process cruises
// cannot: the CLI reads this `.ts` config, fails on an error-severity
// violation with a non-zero exit code, and exits 0 on a clean repository.
function boundaries(repository: string) {
  const result = spawnSync(
    process.execPath,
    [cruiser, "coordinator", "scripts", "--config", configPath],
    { cwd: repository, encoding: "utf8", timeout: commandDeadline },
  );
  assert.equal(result.error, undefined);
  return result;
}

test("the boundaries command exits 0 on a clean repository", async () => {
  const result = await withScratchRepository(
    {
      "coordinator/publication/module.ts": leaf,
      "coordinator/publication.ts": importing("./publication/module.ts"),
    },
    boundaries,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("the boundaries command exits non-zero and names the rule on a violation", async () => {
  const result = await withScratchRepository(
    {
      "coordinator/publication/module.ts": leaf,
      "coordinator/stranger.ts": importing("./publication/module.ts"),
    },
    boundaries,
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /split-folder-is-private-to-its-parent/);
  assert.match(result.stdout, /coordinator\/stranger\.ts/);
});
