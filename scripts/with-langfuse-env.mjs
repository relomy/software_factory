import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

// Runs a command with the Langfuse settings from a private env file, for the
// factory workflow's coordinator step (docs/ci.md "Factory requests"). The file
// is parsed as data, never executed, and only the three keys below are read.
// Telemetry is best-effort: any problem warns (by path or key name, never a
// value) and the command runs without it.
//
//   node scripts/with-langfuse-env.mjs <env-file> -- <command> [args...]

const KEYS = [
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_BASE_URL",
];

// Returns the allowed keys found in `KEY=value` lines. Blank lines, comments,
// other keys and lines without `=` are ignored; one pair of matching quotes
// around a value is removed.
function parseLangfuseEnv(text) {
  const found = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (line.startsWith("#") || at === -1) continue;
    const key = line.slice(0, at).trim();
    if (!KEYS.includes(key)) continue;
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && /^(["']).*\1$/.test(value))
      value = value.slice(1, -1);
    if (value !== "") found[key] = value;
  }
  return found;
}

// The environment overlay for `path`, or `{}` plus a warning when telemetry
// cannot be enabled.
function langfuseEnvFor(path, warn) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    warn(
      `warning: Langfuse env file ${path} is missing or unreadable; running without telemetry`
    );
    return {};
  }
  const found = parseLangfuseEnv(text);
  const missing = KEYS.filter((key) => !(key in found));
  if (missing.length > 0) {
    warn(
      `warning: Langfuse env file ${path} lacks ${missing.join(", ")}; running without telemetry`
    );
    return {};
  }
  return { ...found, LANGFUSE_ENABLED: "1" };
}

function main(argv) {
  const [file, separator, command, ...args] = argv;
  if (!file || separator !== "--" || !command) {
    process.stderr.write(
      "usage: with-langfuse-env.mjs <env-file> -- <command> [args...]\n"
    );
    return 2;
  }
  const overlay = langfuseEnvFor(file, (message) =>
    process.stderr.write(`${message}\n`)
  );
  // Inherited LANGFUSE_* variables never reach the command: with a usable file
  // the file's keys replace them, otherwise the command runs without telemetry.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("LANGFUSE_")
    )
  );
  const child = spawn(command, args, {
    stdio: "inherit",
    env: { ...inherited, ...overlay },
  });
  // The coordinator handles these itself; forward them rather than dying first.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => child.kill(signal));
  child.on("error", () => {
    process.stderr.write(`error: could not start ${command}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
  return undefined;
}

const status = main(process.argv.slice(2));
if (status !== undefined) process.exit(status);
