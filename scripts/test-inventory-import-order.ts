// ESM visits each module at its first request, regardless of how many
// declarations request it or which bindings they import.
import { posix } from "node:path";
import type { Finding } from "./test-inventory-finding.ts";
import type { ImportDeclaration } from "./test-inventory-import-syntax.ts";
import { unquote } from "./test-inventory-unquote.ts";

/** A relative specifier resolved against the importing file; undefined for a package. */
export function resolveLocal(
  file: string,
  quotedSpecifier: string,
): string | undefined {
  const specifier = unquote(quotedSpecifier);
  if (!specifier.startsWith("./") && !specifier.startsWith("../"))
    return undefined;
  return posix.normalize(posix.join(posix.dirname(file), specifier));
}

export function localImportPath(
  declaration: ImportDeclaration,
): string | undefined {
  return resolveLocal(declaration.file, declaration.specifier);
}

export function targetOf(
  declaration: ImportDeclaration,
  renames?: ReadonlyMap<string, string>,
): string {
  const path = localImportPath(declaration);
  return JSON.stringify([
    path === undefined ? "specifier" : "path",
    path === undefined
      ? unquote(declaration.specifier)
      : (renames?.get(path) ?? path),
    declaration.attributes,
  ]);
}

export function compareImportOrder(
  base: ImportDeclaration[],
  head: ImportDeclaration[],
  renames: ReadonlyMap<string, string>,
  scopedOrigins?: ReadonlyMap<string, string>,
): Finding[] {
  const findings: Finding[] = [];
  const heads = firstRequests(head);
  for (const [file, before] of firstRequests(base, renames)) {
    const positions = new Map([...before.keys()].map((key, i) => [key, i]));
    for (const [headFile, after] of heads) {
      if (scopedOrigins && scopedOrigins.get(headFile) !== file) continue;
      let last = -1;
      for (const [key, declaration] of after) {
        const index = positions.get(key);
        const original = before.get(key);
        if (index === undefined || !original) continue;
        if (index < last) {
          findings.push({
            label: "import order edit",
            fails: true,
            detail: unquote(declaration.specifier),
            removed: [...original.comments, ...original.tokens],
            added: [...declaration.comments, ...declaration.tokens],
          });
        }
        last = Math.max(last, index);
      }
    }
  }
  return findings;
}

export function firstRequests(
  imports: ImportDeclaration[],
  renames?: ReadonlyMap<string, string>,
) {
  const files = new Map<string, Map<string, ImportDeclaration>>();
  for (const declaration of imports) {
    if (
      declaration.tokens[1]?.text === "type" &&
      declaration.bindings.every((binding) =>
        binding.imported.startsWith("type "),
      )
    )
      continue;
    const key = targetOf(declaration, renames);
    const first =
      files.get(declaration.file) ?? new Map<string, ImportDeclaration>();
    if (!first.has(key)) first.set(key, declaration);
    files.set(declaration.file, first);
  }
  return files;
}
