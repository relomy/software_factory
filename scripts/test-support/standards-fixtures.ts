// Source text the standards rules test lints. It lives outside a test file because it
// holds the very strings `standards/no-untracked-test-input` rejects there.
const IMPORTS = 'import { join } from "node:path";\n';

/** Reads of an untracked path, and the CI-only variable: each fails in a test file. */
export const forbiddenInTests: Record<string, string> = {
  "a readFileSync of an .env path": 'readFileSync(".env", "utf8");\n',
  "a readFile of a joined .env path": `${IMPORTS}await readFile(join(root, ".sandcastle", ".env"));\n`,
  "a member call on a nested .env path": 'fs.existsSync(".sandcastle/.env");\n',
  "a stat of the generated hooks directory": 'await stat(".husky/_");\n',
  "a readdir of a joined hooks directory": `${IMPORTS}readdirSync(join(root, ".husky/_"));\n`,
  "a statSync of a template with the hooks directory":
    "statSync(`${root}/.husky/_/pre-commit`);\n",
  "a nested join": `${IMPORTS}await access(resolve(root, join("a", ".husky/_/h")));\n`,
  "a copyFile source": 'copyFileSync(".env", target);\n',
  "a createReadStream": 'createReadStream(".husky/_/h");\n',
  "a GITHUB_HEAD_REF string": 'export const name = "GITHUB_HEAD_REF";\n',
  "a GITHUB_HEAD_REF property":
    'export const env = { GITHUB_HEAD_REF: "x" };\n',
  "a GITHUB_HEAD_REF read": "export const ref = process.env.GITHUB_HEAD_REF;\n",
};

export const forbiddenOutsideTests =
  'readFileSync(".env");\nreadFileSync(".husky/_/h");\n';

/** Text that names an untracked path without reading it, and reads of tracked paths. */
export const allowedInTests = [
  'export const hooks = { directory: ".husky/_" };',
  'git(source, "config", "core.hooksPath", ".husky/_");',
  'writeFileSync(join(root, ".gitignore"), ".env\\nlogs/\\n");',
  'await writeFile(join(root, ".sandcastle", ".env"), "SECRET=1\\n");',
  'await mkdir(join(source, ".husky/_"), { recursive: true });',
  'await symlink(target, join(worktree, ".husky/_"));',
  'assert.equal(outcome.directory, ".husky/_");',
  "export const a = process.env.PATH;",
  'export const b = "process.env.PATH";',
  'readFileSync(".husky/pre-commit");',
  'readFileSync(".husky/_shim");',
  'readFileSync(".environment");',
  "",
].join("\n");
