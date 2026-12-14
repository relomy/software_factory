import cp from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, relative } from "node:path";
import { promisify } from "node:util";

// Counts the processes this Node process starts, per owning test file, for
// scripts/spawn-report.ts. The unit runner preloads it next to the fetch guard
// through NODE_OPTIONS, so a Node subprocess a test starts counts under the same
// test file. Processes those subprocesses' children start are not counted.
//
// It must not change behaviour: each wrapper forwards `this`, the arguments and
// the result untouched, and keeps what other code reads off the original function,
// above all its util.promisify.custom, without which promisify(execFile) resolves
// a bare string and not { stdout, stderr }.
//
// One line per process, `<kind>\t<command>`, appended to a file named for the test
// file inside FACTORY_SPAWN_COUNT_DIR. A write that fails is dropped, so counting
// can never fail a test.

const directory = process.env.FACTORY_SPAWN_COUNT_DIR;
const owner = directory === undefined ? undefined : owningTestFile();

// A test file's own process takes its name from the entry point and hands it to
// every Node process it starts through the environment.
function owningTestFile(): string | undefined {
  const inherited = process.env.FACTORY_SPAWN_COUNT_FILE;
  if (inherited) return inherited;
  const entry = process.argv[1];
  if (entry === undefined || !/\.test\.(?:m?js|ts)$/u.test(entry)) {
    return undefined;
  }
  try {
    // The temporary directory is a symlink on macOS; resolve both sides so the name is stable.
    const file = relative(realpathSync(process.cwd()), realpathSync(entry));
    process.env.FACTORY_SPAWN_COUNT_FILE = file;
    return file;
  } catch {
    // An entry that cannot be resolved is not counted; counting never fails a process.
    return undefined;
  }
}

function commandName(kind: string, command: unknown): string {
  if (kind === "fork") return "node";
  const text = String(command).trim();
  const first =
    kind === "exec" || kind === "execSync" ? text.split(/\s+/u)[0] : text;
  return basename(first ?? "").replaceAll(/\s/gu, "_");
}

const log =
  directory === undefined || owner === undefined
    ? undefined
    : join(directory, encodeURIComponent(owner));

function record(kind: string, command: unknown): void {
  if (log === undefined) return;
  try {
    appendFileSync(log, `${kind}\t${commandName(kind, command)}\n`);
  } catch {
    // Counting is best effort.
  }
}

// exec calls execFile, which a test may also reach directly: only the outermost
// wrapper on the call stack counts.
let depth = 0;

type Starter = (this: unknown, ...args: unknown[]) => unknown;

function isStarter(value: unknown): value is Starter {
  return typeof value === "function";
}

function counting(kind: string, original: Starter): Starter {
  const wrapper: Starter = function (...args) {
    if (depth === 0) record(kind, args[0]);
    depth += 1;
    try {
      return original.apply(this, args);
    } finally {
      depth -= 1;
    }
  };
  Object.defineProperty(wrapper, "name", { value: original.name });
  Object.defineProperty(wrapper, "length", { value: original.length });
  const custom: unknown = Object.getOwnPropertyDescriptor(
    original,
    promisify.custom,
  )?.value;
  if (isStarter(custom)) {
    Object.defineProperty(wrapper, promisify.custom, {
      value: counting(kind, custom),
      configurable: true,
      writable: true,
    });
  }
  return wrapper;
}

if (log !== undefined) {
  for (const kind of [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(cp, kind);
    const original: unknown = descriptor?.value;
    if (descriptor === undefined || !isStarter(original)) continue;
    Object.defineProperty(cp, kind, {
      ...descriptor,
      value: counting(kind, original),
    });
  }
  syncBuiltinESMExports();
}
