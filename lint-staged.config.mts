// Pre-commit tasks. A function entry returns a complete command, so lint-staged appends no staged file list: the
// project-wide checks run once per commit, and only when a file they cover is staged. Each project-wide check
// sits after the formatter in the same sequence, so it never reads a file the formatter is still writing.
const typescript = /\.[cm]?tsx?$/;
const boundarySources = /\.(ts|mts|mjs)$/;
const markdown = /\.md$/;

export default {
  "*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}": [
    "oxfmt --no-error-on-unmatched-pattern",
    "node scripts/ratchet-cli.ts",
    // Same command as `npm run typecheck`; it checks the working tree, and CI checks the commit.
    (files: string[]) =>
      files.some((file) => typescript.test(file))
        ? "tsc --noEmit -p tsconfig.scripts.json"
        : [],
    // Same command as `npm run boundaries`; it reads the files the formatter just wrote.
    (files: string[]) =>
      files.some((file) => boundarySources.test(file))
        ? "depcruise coordinator scripts --config scripts/dependency-cruiser.config.ts"
        : [],
  ],
  "!(*.{js,mjs,cjs,jsx,ts,mts,cts,tsx})": [
    "oxfmt --no-error-on-unmatched-pattern",
    // Same command as `npm run docs:paths`.
    (files: string[]) =>
      files.some((file) => markdown.test(file))
        ? "node scripts/docs-paths.ts"
        : [],
  ],
};
