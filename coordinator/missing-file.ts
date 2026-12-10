import { readFile } from "node:fs/promises";

// The one rule for "the file is missing": ENOENT is missing. ENOTDIR (a path under a regular file) is
// missing only when the caller opts in. Every other code, such as EACCES, is a real error.
export function isMissing(
  error: unknown,
  options: { notADirectory?: boolean } = {}
): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return (
    code === "ENOENT" || (options.notADirectory === true && code === "ENOTDIR")
  );
}

export async function readIfPresent(
  path: string,
  encoding: BufferEncoding = "utf8",
  options: { notADirectory?: boolean } = {}
): Promise<string | undefined> {
  try {
    return await readFile(path, encoding);
  } catch (error) {
    if (isMissing(error, options)) return undefined;
    throw error;
  }
}
