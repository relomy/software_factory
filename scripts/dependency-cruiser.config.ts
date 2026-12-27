// Dependency boundary check, run by `npm run boundaries`.
//
// A split folder holds a module's private implementation (#504, #1057): the
// folder beside a parent file of the same name, which may be a deliberate deep
// module or a file split for size. Only the parent file may import from the
// folder, so a test goes through the parent's interface and a refactor inside
// the folder cannot break it. The folders need not exist: the rule matches
// nothing until a file appears in one. Two more rules (#625) forbid
// `coordinator/` importing `scripts/` outside the shared test support, and
// production code importing test-only files. Import cycles are oxlint's
// `import/no-cycle`, not this check.
//
// Repo-local on purpose: this is a pilot, so it stays out of `ts-standard`
// until the rule has proved itself.
import type { IConfiguration } from "dependency-cruiser";

// The single source of truth for which folders are split folders. A folder's
// parent is derived from its name: `coordinator/publication/` has
// the parent `coordinator/publication.ts`.
export const splitFolders = [
  "coordinator/sandcastle-runner",
  "coordinator/publication",
  "coordinator/explore",
  "coordinator/activity",
  "scripts/mutation",
  "coordinator/gh",
  "coordinator/report",
  "coordinator/run-comment",
  "coordinator/writer-session",
  "coordinator/cli",
  "scripts/forwarded-request",
  "coordinator/run-repository",
  "scripts/claude-task-acceptance",
  "scripts/command-report",
  "scripts/claude-failure-acceptance",
  "scripts/onboard",
  "scripts/test-inventory-pairs",
  "coordinator/browser-review-runner",
];

// Files the parser cannot read. `parser: "swc"` is the only parser that reads
// both `.mjs` and `.ts` here (dependency-cruiser does not support TypeScript
// 7), and its visitor throws on an `await using` declaration. A listed file is
// not checked as an importer, so keep the list to files that need it; the test
// fails when a listed file no longer has a `using` declaration.
export const unparsableFiles = ["coordinator/retry-archive.ts"];

const sourceExtension = "(?:mjs|cjs|js|mts|cts|ts)";

// `from.path` has one capture group for a file inside any folder (`$1`) and one
// per split folder for that folder's parent (`$2` on). The rule's `to.pathNot`
// lets the importer reach exactly the folder it captured. A group that did not
// take part in the match is empty, and `^/` matches no repository-relative
// path.
//   in a folder:  `coordinator/publication/x.ts`         captures `coordinator/publication`
//   the parent:   `coordinator/publication.mjs` or `.ts`  captures `coordinator/publication`
// Tests (`coordinator/publication.test.ts`,
// `coordinator/publication-summary.test.ts`) and other files with a dash
// (`coordinator/publication-summary.ts`) are not the parent, so they stay
// outside the boundary. The expression has no nested quantifier:
// dependency-cruiser refuses a rule it judges unsafe.
const parents = splitFolders.map(
  (folder) => `^(${folder})\\.${sourceExtension}$`,
);
// The final `^` makes the rule apply to every other file, which captures nothing.
const importerPath = ["^([^/]+/[^/]+)/", ...parents, "^"].join("|");
const allowedTargets = Array.from(
  { length: splitFolders.length + 1 },
  (_group, index) => `^$${index + 1}/`,
).join("|");

// Test-only files, by the repository's naming: tests (`x.test.ts`), fixtures
// (`x-fixtures.ts`, `x-fixture.mjs`, `cli-fixture-identity.ts`), fakes
// (`x-fake.ts`, `x-fakes.ts`), test harnesses (`x-harness.mjs`), test child
// processes (`x-child.mjs`), the `fixtures/` and `test-support/` folders, and
// `coordinator/test-*` helpers
// (`coordinator/test-git-env.ts`). `scripts/test-*` is the test tooling
// itself (`scripts/test-inventory.ts`), so it is production code here. So is
// `coordinator/fixture-runner.ts`, the second adapter of the phase runner seam
// (docs/architecture.md).
export const testOnlyPath = [
  `\\.test\\.${sourceExtension}$`,
  `-fixtures?[.-][^/]*$`,
  `-fakes?\\.${sourceExtension}$`,
  `-harness\\.${sourceExtension}$`,
  `-child\\.${sourceExtension}$`,
  "(?:^|/)(?:fixtures|test-support)/",
  "^coordinator/test-",
].join("|");

const config: IConfiguration = {
  forbidden: [
    {
      name: "split-folder-is-private-to-its-parent",
      comment:
        "Modules in a split folder are a module's private implementation, importable only by the parent file of the same name (#504, #1057). Import the parent instead, and test through it.",
      severity: "error",
      from: { path: importerPath },
      to: {
        path: `^(?:${splitFolders.join("|")})/`,
        pathNot: allowedTargets,
      },
    },
    {
      name: "coordinator-does-not-import-scripts",
      comment:
        "`coordinator/` is the factory and `scripts/` the CI and repository tooling around it (#625; README.md, Layout), so the factory never loads the tooling. Only `scripts/test-support/` is shared, and only with test-only files (rule `production-does-not-import-test-only-files`).",
      severity: "error",
      from: { path: "^coordinator/" },
      to: { path: "^scripts/", pathNot: "^scripts/test-support/" },
    },
    {
      name: "production-does-not-import-test-only-files",
      comment:
        "Production code must not load tests, fixtures, fakes or test child processes (#625; CODING_STANDARDS.md, Process, tests and boundaries). Move what production needs out of the test-only file, or name a test helper as test-only.",
      severity: "error",
      from: { pathNot: testOnlyPath },
      to: { path: testOnlyPath },
    },
  ],
  options: {
    parser: "swc",
    tsConfig: { fileName: "tsconfig.scripts.json" },
    exclude: {
      path: [
        "node_modules",
        ...unparsableFiles.map((file) => `^${file}$`),
      ].join("|"),
    },
    doNotFollow: { path: "node_modules" },
    enhancedResolveOptions: {
      extensions: [".mjs", ".ts", ".js", ".cjs", ".mts", ".cts", ".json"],
    },
  },
};

export default config;
