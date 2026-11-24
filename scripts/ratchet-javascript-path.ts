// The extensions the ratchet treats as JavaScript: the typescript-only rule and
// the conversion exemption (ratchet-new-entries.ts) share this one definition.
import { extname } from "node:path";

const extensions = new Set([".js", ".mjs", ".cjs", ".jsx"]);

export function isJavaScriptPath(path: string): boolean {
  return extensions.has(extname(path));
}
