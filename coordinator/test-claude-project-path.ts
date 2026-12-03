// Test-only copy of Sandcastle 0.14.0's Claude session directory protocol.
// Keep this function self-contained: fake CLIs embed it in their sandbox script.
export function encodeClaudeProjectPath(cwd: string) {
  const isRoot = cwd === "/" || /^[A-Za-z]:[\\/]?$/u.test(cwd);
  const normalized = isRoot ? cwd : cwd.replace(/[\\/]+$/u, "");
  const encoded = normalized.replaceAll(/[^A-Za-z0-9]/gu, "-");
  if (encoded.length <= 200) return encoded;
  const hash = normalized
    .split("")
    .reduce((acc, unit) => Math.imul(31, acc) + (unit.codePointAt(0) ?? 0), 0);
  return `${encoded.slice(0, 200)}-${Math.abs(Math.imul(hash, 1)).toString(36)}`;
}
