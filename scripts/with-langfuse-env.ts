import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

// Runs a command with the Langfuse settings from a private env file, for the
// factory workflow's coordinator step (docs/ci.md "Factory requests"). The file
// is parsed as data, never executed, and only the three keys below are read.
// Telemetry is best-effort: any problem warns (by path or key name, never a
// value) and the command runs without it.
//
//   node scripts/with-langfuse-env.ts <env-file> -- <command> [args...]

const KEYS = [
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_BASE_URL",
];

// Returns the allowed keys found in `KEY=value` lines, each optionally
// prefixed with `export `. Blank lines, comments, other keys and lines without
// `=` are ignored; one pair of matching quotes around a value is removed. A
// `#` after the value is part of the value, not a comment: only whole lines
// starting with `#` are comments.
function parseLangfuseEnv(text: string) {
  const found: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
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
function langfuseEnvFor(path: string, warn: (message: string) => unknown) {
  let text: string;
  let mode: number;
  let owner: number;
  try {
    // One open file: the mode and owner checked are those of the content read.
    const fd = openSync(path, "r");
    try {
      ({ mode, uid: owner } = fstatSync(fd));
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    warn(
      `warning: Langfuse env file ${path} is missing or unreadable; running without telemetry`,
    );
    return {};
  }
  if (typeof process.getuid === "function" && owner !== process.getuid()) {
    warn(
      `warning: Langfuse env file ${path} is owned by another user; running without telemetry`,
    );
    return {};
  }
  if ((mode & 0o077) !== 0) {
    // The mode only: never the content.
    warn(
      `warning: Langfuse env file ${path} has mode 0${(mode & 0o777).toString(8)}, readable beyond its owner; loading it anyway`,
    );
  }
  const found = parseLangfuseEnv(text);
  const missing = KEYS.filter((key) => !(key in found));
  if (missing.length > 0) {
    warn(
      `warning: Langfuse env file ${path} lacks ${missing.join(", ")}; running without telemetry`,
    );
    return {};
  }
  return { ...found, LANGFUSE_ENABLED: "1" };
}

function main(argv: string[]) {
  const [file, separator, command, ...args] = argv;
  if (!file || separator !== "--" || !command) {
    process.stderr.write(
      "usage: with-langfuse-env.ts <env-file> -- <command> [args...]\n",
    );
    return 2;
  }
  const overlay = langfuseEnvFor(file, (message: string) =>
    process.stderr.write(`${message}\n`),
  );
  // Inherited LANGFUSE_* variables never reach the command: with a usable file
  // the file's keys replace them, otherwise the command runs without telemetry.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("LANGFUSE_"),
    ),
  );
  const child = spawn(command, args, {
    stdio: "inherit",
    env: { ...inherited, ...overlay },
  });
  // The coordinator handles these itself; forward them rather than dying first.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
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
