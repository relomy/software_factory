// Files a disposable fixture repository needs for this repository's husky hooks to run: lint-staged calls
// `node scripts/ratchet-cli.ts`, which needs the ratchet sources, `scripts/package.json` (module type) and an allowance.
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const hookFixturePaths = [
  "package.json",
  "package-lock.json",
  ".lintstagedrc",
  ".oxlintrc.json",
  "tsconfig.scripts.json",
  "scripts/tsconfig.json",
  "scripts/test-portability.mjs",
  "scripts/package.json",
  "scripts/ratchet.ts",
  "scripts/ratchet-base-allowance.ts",
  "scripts/ratchet-oxlint.ts",
  "scripts/ratchet-count-rules.ts",
  "scripts/ratchet-transfer.ts",
  "scripts/ratchet-new-entries.ts",
  "scripts/ratchet-growth.ts",
  "scripts/ratchet-javascript-path.ts",
  "scripts/ratchet-allowance-file.ts",
  "scripts/ratchet-hints.ts",
  "scripts/ratchet-typescript.ts",
  "scripts/ratchet-cli.ts",
  ".prettierrc",
  ".husky/commit-msg",
  ".husky/pre-commit",
  "scripts/check-commit-subject.sh",
];

export async function copyHookFixtureFiles(repositoryRoot, source) {
  for (const path of hookFixturePaths) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    await cp(join(repositoryRoot, path), join(source, path));
  }
  await writeFile(
    join(source, "scripts/ratchet-allowance.json"),
    '{"scripts/test-portability.mjs":{"typescript-only":1}}\n'
  );
}
