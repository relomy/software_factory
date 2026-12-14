// Reads and writes the checked-in Allowance file.
import { readFileSync, writeFileSync } from "node:fs";
import type { Allowance } from "./ratchet.ts";

export const allowanceFile = "scripts/ratchet-allowance.json";

// Parses and validates the Allowance; `contents` defaults to the file at `path`.
export function readAllowance(
  path: string,
  contents = readFileSync(path, "utf8"),
): Allowance {
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must be an object of files`);
  }
  for (const [file, rules] of Object.entries(parsed)) {
    const valid =
      typeof rules === "object" &&
      rules !== null &&
      Object.values(rules as Record<string, unknown>).every(
        (n: unknown) => Number.isInteger(n) && (n as number) >= 1,
      );
    if (!valid) {
      throw new Error(`${path}: ${file} must map rules to counts of 1 or more`);
    }
  }
  return parsed as Allowance;
}

export function writeAllowance(path: string, allowance: Allowance): void {
  const contents = `${JSON.stringify(allowance, null, 2)}\n`;
  if (readFileSync(path, "utf8") !== contents) writeFileSync(path, contents);
}
