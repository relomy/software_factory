// Files a disposable fixture repository needs for this repository's husky hooks to run: lint-staged calls
// `node scripts/ratchet-cli.ts`, which needs the ratchet sources, `scripts/package.json` (module type) and an allowance.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Every ratchet module (`scripts/ratchet.ts`, `scripts/ratchet-*.ts`), so a new one needs no fixture list edit.
export function ratchetModulePaths(repositoryRoot: string) {
  return readdirSync(join(repositoryRoot, "scripts"))
    .filter((name) => /^ratchet(-[a-z-]+)?\.ts$/.test(name))
    .map((name) => `scripts/${name}`);
}

// The oxlint JS plugins .oxlintrc.json loads; lint fails in a fixture that lacks one.
export const lintPluginPaths = [
  "scripts/test-portability.ts",
  "scripts/standards-rules.ts",
];

// What a fixture needs to run lint: the plugins and every ratchet module.
export function lintFixturePaths(repositoryRoot: string) {
  return [...lintPluginPaths, ...ratchetModulePaths(repositoryRoot)];
}

// The copied tooling holds grandfathered type and non-null assertions, and a
// fixture's allowance lists none of them: switch both rules off for the copied
// files in the fixture's config.
export function exemptCopiedAssertions(
  fixtureRoot: string,
  repositoryRoot: string,
) {
  const path = join(fixtureRoot, ".oxlintrc.json");
  const config: unknown = JSON.parse(
    readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, ""),
  );
  if (typeof config !== "object" || config === null) return;
  const existing: unknown[] =
    "overrides" in config && Array.isArray(config.overrides)
      ? config.overrides
      : [];
  const exempted = {
    files: lintFixturePaths(repositoryRoot),
    rules: {
      "typescript/consistent-type-assertions": "off",
      "typescript/no-non-null-assertion": "off",
    },
  };
  writeFileSync(
    path,
    JSON.stringify({ ...config, overrides: [...existing, exempted] }, null, 2),
  );
}

export const hookFixturePaths = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "lint-staged.config.mts",
  "oxfmt.config.mts",
  ".oxlintrc.json",
  "tsconfig.scripts.json",
  "scripts/tsconfig.json",
  ...lintPluginPaths,
  "scripts/package.json",
  "scripts/dependency-cruiser.config.ts",
  ".husky/commit-msg",
  ".husky/pre-commit",
];

export async function copyHookFixtureFiles(
  repositoryRoot: string,
  source: string,
) {
  for (const path of [
    ...hookFixturePaths,
    ...ratchetModulePaths(repositoryRoot),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    await cp(join(repositoryRoot, path), join(source, path));
  }
  exemptCopiedAssertions(source, repositoryRoot);
  // `pnpm run boundaries` cruises `coordinator` and fails when the directory is missing; git keeps it only with a file.
  await mkdir(join(source, "coordinator"), { recursive: true });
  await writeFile(join(source, "coordinator/.gitkeep"), "");
  await writeFile(join(source, "scripts/ratchet-allowance.json"), "{}\n");
}
