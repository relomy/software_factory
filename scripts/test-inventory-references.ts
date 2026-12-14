// Where the code of the working tree reads a member by name.
import { spawnSync } from "node:child_process";
import { cleanEnv } from "./test-inventory-worktree.ts";

const CODE_GLOBS = ["*.mjs", "*.cjs", "*.js", "*.ts", "*.mts"];

// Where the code of the working tree reads `.name`, `?.name` or `["name"]`, in
// tracked and untracked files, outside the parent file: callers a dropped
// wrapper would still serve (an engine, a subclass, a test or fixture).
export function memberReferences(root: string, name: string, parent: string) {
  const found = spawnSync(
    "git",
    ["grep", "-n", "-I", "-w", "-F", "--untracked", name, "--", ...CODE_GLOBS],
    {
      cwd: root,
      env: cleanEnv(),
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (found.error) throw found.error;
  const escaped = name.replace(/\$/g, "\\$");
  const member = new RegExp(
    `(?:\\?\\.|\\.)\\s*${escaped}(?![\\w$])|\\[\\s*["'\`]${escaped}["'\`]\\s*\\]`,
  );
  return found.stdout.split("\n").flatMap((hit) => {
    const [path = "", line = "", ...text] = hit.split(":");
    return path !== parent && member.test(text.join(":"))
      ? [`${path}:${line}`]
      : [];
  });
}
