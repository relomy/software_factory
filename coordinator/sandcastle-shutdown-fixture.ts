// The real Sandcastle shutdown registry, for tests of a process that holds an open sandbox. Sandcastle does not export
// `registerShutdown`, so this finds the chunk of the installed package that defines it and calls the real function:
// the real SIGINT and SIGTERM handlers are installed, as an open sandbox or worktree installs them. If a Sandcastle
// upgrade moves or renames it this throws, so the signal tests cannot pass without the real handler. Not a test.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function registerRealSandcastleShutdown(teardown: () => void) {
  const entry = fileURLToPath(import.meta.resolve("@ai-hero/sandcastle"));
  const dist = dirname(entry);
  const chunk = readdirSync(dist).find(
    (name) =>
      name.endsWith(".js") &&
      readFileSync(join(dist, name), "utf8").includes("var registerShutdown ="),
  );
  if (chunk === undefined)
    throw new Error("Sandcastle's shutdown registry was not found");
  const module: unknown = await import(pathToFileURL(join(dist, chunk)).href);
  if (
    typeof module !== "object" ||
    module === null ||
    !("registerShutdown" in module) ||
    !isRegister(module.registerShutdown)
  )
    throw new Error("Sandcastle's chunk does not export registerShutdown");
  return module.registerShutdown(teardown);
}

function isRegister(
  value: unknown,
): value is (teardown: () => void) => () => void {
  return typeof value === "function";
}
