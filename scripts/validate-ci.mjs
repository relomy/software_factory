import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const control = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [phase, directory, expected] = process.argv.slice(2);
const source = resolve(directory || ".");
function run(command, args) {
  const result = spawnSync(command, args, { cwd: source, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
try {
  if (phase === "format") {
    // Explicit data-only trusted config; no PR config, plugins, ignore file or
    // editorconfig discovery. Parsing source files does not execute them.
    run(process.execPath, [
      join(control, "node_modules/prettier/bin/prettier.cjs"),
      "--config",
      join(control, ".prettierrc"),
      "--no-editorconfig",
      "--ignore-path",
      join(control, "scripts/ci-format.ignore"),
      "--ignore-unknown",
      "--check",
      ".",
    ]);
  } else if (phase === "test") {
    if (process.platform !== "linux")
      throw new Error(
        "Protected CI tests require Linux Bubblewrap. macOS is blocked: nesting Seatbelt would skip required integration tests."
      );
    if (!/^[a-f0-9]{40}$/.test(expected || ""))
      throw new Error("Expected full revision SHA");
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: source, encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    if (
      git("rev-parse", "HEAD") !== expected ||
      git("status", "--porcelain", "--untracked-files=all")
    )
      throw new Error(
        "Validation source must be the pristine requested revision"
      );
    if (
      git("ls-files", "--stage")
        .split("\n")
        .some((line) => line.startsWith("120000 "))
    )
      throw new Error(
        "Validation source must not contain symlinks to mutable inputs"
      );
    // Never install from PR manifests/locks. Bind trusted dependency trees over
    // empty mountpoints, rejecting symlinks and tracked node_modules entirely.
    const mounts = [];
    for (const relative of ["", "coordinator"]) {
      const parent = join(source, relative);
      if (!lstatSync(parent).isDirectory())
        throw new Error("Source directory must not be a symlink");
      const target = join(parent, "node_modules");
      mkdirSync(target);
      mounts.push("--ro-bind", join(control, relative, "node_modules"), target);
    }
    const files = ["coordinator", "scripts"].flatMap((dir) => {
      if (!lstatSync(join(source, dir)).isDirectory())
        throw new Error("Test directory must not be a symlink");
      const names = readdirSync(join(source, dir))
        .filter((name) => name.endsWith(".test.mjs"))
        .sort();
      if (!names.length) throw new Error(`No tests in ${dir}`);
      return names.map((name) => join(dir, name));
    });
    // Kernel-enforced read-only source, harness, installed dependencies and
    // runner command files. Only the wrapper's private scratch is writable.
    // PID isolation contains detached children as well as the direct test tree.
    const scratch = process.env.TMPDIR;
    if (!scratch || scratch === "/tmp" || source.startsWith(`${scratch}/`))
      throw new Error("Private scratch outside source is required");
    run("bwrap", [
      "--die-with-parent",
      "--new-session",
      "--unshare-all",
      "--cap-drop",
      "ALL",
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--bind",
      scratch,
      scratch,
      ...mounts,
      "--setenv",
      "HOME",
      scratch,
      "--setenv",
      "TMPDIR",
      scratch,
      "--",
      process.execPath,
      "--test",
      "--test-reporter=dot",
      ...files,
    ]);
  } else
    throw new Error(
      "Usage: validate-ci.mjs <format|test> <source> [expected SHA]"
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
