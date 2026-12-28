// What the unit runner's tests share: the runner and its fixture test files.
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { psAvailable } from "../coordinator/test-capabilities.ts";

export const runner = new URL("./run-unit-tests.mjs", import.meta.url);
export const hang = fixture("unit-test-hang.ts");
export const failure = fixture("unit-test-failure.ts");
export const skipWithoutPs = psAvailable() ? false : "sandbox denies /bin/ps";

export function fixture(name: string) {
  return relative(
    process.cwd(),
    fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
  );
}
