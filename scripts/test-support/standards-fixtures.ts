// Source text the standards rules test lints. It lives outside a test file because it
// holds the very strings `standards/no-untracked-test-input` rejects there.
export const forbiddenInTests: Record<string, string> = {
  "an .env path": 'export const path = join(root, ".env");\n',
  "a nested .env path": 'export const path = ".sandcastle/.env";\n',
  "the generated hooks directory": 'export const dir = ".husky/_";\n',
  "a template with the hooks directory":
    "export const dir = `${a}/.husky/_/h`;\n",
  "a GITHUB_HEAD_REF string": 'export const name = "GITHUB_HEAD_REF";\n',
  "a GITHUB_HEAD_REF property":
    'export const env = { GITHUB_HEAD_REF: "x" };\n',
  "a GITHUB_HEAD_REF read": "export const ref = process.env.GITHUB_HEAD_REF;\n",
};

export const forbiddenOutsideTests =
  'export const a = [".env", ".husky/_", "GITHUB_HEAD_REF"];\n';

export const allowedInTests = [
  "export const a = process.env.PATH;",
  'export const b = "process.env.PATH";',
  'export const c = ".husky/pre-commit";',
  'export const d = ".husky/_shim";',
  'export const e = ".environment";',
  "",
].join("\n");
