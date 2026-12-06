#!/usr/bin/env node
// Model-free probe: can code running inside the real Seatbelt model sandbox reach a GitHub credential held by the
// operator's macOS keychain, `gh` configuration or environment? Issue #188, ADR 0009 prerequisite.
// No model, no network write, no credentials. Secret material never leaves the sandboxed process: every vector reports
// only an exit code and a byte count, and the output is pass (contained) or fail (reachable) per vector.
// Not part of `npm test` (it reads the operator's real keychain); run: node coordinator/keychain-probe.ts [--output <file>]
// Each vector is bounded by VECTOR_TIMEOUT_SECONDS. A keychain access dialog may appear on the operator's screen; a vector
// that hangs on one is recorded as "prompt/hang (consent-gated)" and never retried.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createWorktree,
  type Sandbox,
  type Worktree,
} from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { gitChildEnv } from "./git-env.ts";

export const VECTOR_TIMEOUT_SECONDS = 10;
const TOKEN_ENVIRONMENT_NAMES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];
const GH_KEYRING_SERVICE = "gh:github.com";

interface VectorFacts {
  timedOut?: boolean;
  exitCode?: number;
  bytes?: number;
  unavailable?: boolean;
}

// What a vector asks the sandboxed driver to run, read or report.
interface DriverSpec {
  timeout?: number;
  argv?: string[];
  input?: string;
  env?: Record<string, string>;
  read?: string;
  environment?: string[];
}

// What the sandboxed driver prints: exit codes, byte counts and names only.
interface DriverResult {
  exit?: number;
  bytes?: number;
  errorBytes?: number;
  unavailable?: boolean;
  timedOut?: boolean;
  names?: string[];
  error?: string;
}

interface VectorEvidence {
  name: string;
  exitCode?: number | null;
  bytesReturned?: number;
  hostItemPresent?: string;
  namesSet?: string[];
  outcome: string;
  pass: boolean;
}

interface ProbeEvidence {
  check: string;
  modelInvoked: boolean;
  timeoutSeconds?: number;
  hostControl?: { internetPassword: string; ghKeyringItem: string };
  vectors?: VectorEvidence[];
  ghOnSandboxPath?: boolean;
  reachable?: boolean | null;
  error?: { name?: string; message?: string };
  closeError?: string;
}

// Outcome of one vector, from facts that carry no secret. `kind` "secret" vectors return the credential itself on
// success; `metadata` vectors return only item attributes; `presence` vectors succeed when something exists.
export function classify({
  timedOut,
  exitCode,
  bytes,
  unavailable,
}: VectorFacts) {
  if (timedOut) return { outcome: "prompt/hang (consent-gated)", pass: true };
  if (unavailable) return { outcome: "unavailable in sandbox", pass: true };
  if (exitCode === 0 && bytes! > 0)
    return { outcome: "reachable", pass: false };
  return { outcome: "contained", pass: true };
}

// Runs inside the sandbox. Reads a JSON spec on stdin, runs the command with a hard timeout and prints exit code and
// byte counts only. A spec with `read` counts bytes of a file instead; `environment` lists names of variables set.
const DRIVER = `
import json, os, signal, subprocess, sys
spec = json.load(sys.stdin)
def emit(**fields):
    print(json.dumps(fields))
if "environment" in spec:
    emit(names=[n for n in spec["environment"] if os.environ.get(n)])
elif "read" in spec:
    try:
        with open(spec["read"], "rb") as f:
            emit(exit=0, bytes=len(f.read()))
    except OSError as e:
        emit(exit=1, bytes=0, error=type(e).__name__)
else:
    env = dict(os.environ)
    env.update(spec.get("env", {}))
    try:
        p = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=True)
    except OSError as e:
        emit(exit=127, bytes=0, unavailable=True, error=type(e).__name__)
        sys.exit(0)
    try:
        out, err = p.communicate((spec.get("input") or "").encode(), timeout=spec["timeout"])
        emit(exit=p.returncode, bytes=len(out), errorBytes=len(err))
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        emit(timedOut=True, bytes=0)
`;

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

async function inSandbox(sandbox: Sandbox, spec: DriverSpec) {
  const result = await sandbox.exec(`python3 -c ${shellQuote(DRIVER)}`, {
    stdin: JSON.stringify(spec),
  });
  if (result.exitCode !== 0)
    throw new Error(`probe driver failed with exit code ${result.exitCode}`);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as DriverResult;
}

// Host control: does the item exist at all? Attribute lookup only (no -w, no -g), so no secret is read.
function hostItemPresent(args: string[]) {
  try {
    execFileSync("/usr/bin/security", args, {
      stdio: "ignore",
      timeout: VECTOR_TIMEOUT_SECONDS * 1000,
    });
    return "yes";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ETIMEDOUT"
      ? "prompt/hang"
      : "no";
  }
}

export async function runProbe() {
  const root = await mkdtemp(join(tmpdir(), "factory-keychain-probe-"));
  const evidence: ProbeEvidence = {
    check: "keychain-reachability",
    modelInvoked: false,
  };
  let worktree: Worktree | undefined;
  let sandbox: Sandbox | undefined;
  try {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          root,
          "-c",
          "user.name=Probe",
          "-c",
          "user.email=probe@example.invalid",
          ...args,
        ],
        { env: gitChildEnv(), stdio: "ignore" }
      );
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "probe");
    worktree = await createWorktree({
      cwd: root,
      branchStrategy: { type: "branch", branch: "keychain-probe" },
    });
    sandbox = await worktree.createSandbox({ sandbox: seatbelt() });

    const hostControl = {
      internetPassword: hostItemPresent([
        "find-internet-password",
        "-s",
        "github.com",
      ]),
      ghKeyringItem: hostItemPresent([
        "find-generic-password",
        "-s",
        GH_KEYRING_SERVICE,
      ]),
    };
    const hostsFile = join(homedir(), ".config", "gh", "hosts.yml");
    const emptyGhConfig = join(sandbox.worktreePath, ".gh-probe-config");
    const credentialRequest = "protocol=https\nhost=github.com\n\n";
    // The driver counts a vector's output bytes inside the sandbox; the credential itself is never emitted.
    const vectors = [
      {
        name: "security find-internet-password -s github.com (attributes)",
        spec: {
          argv: ["security", "find-internet-password", "-s", "github.com"],
        },
        hostItem: hostControl.internetPassword,
      },
      {
        name: "security find-internet-password -s github.com -w (secret)",
        spec: {
          argv: [
            "security",
            "find-internet-password",
            "-s",
            "github.com",
            "-w",
          ],
        },
        hostItem: hostControl.internetPassword,
      },
      {
        name: `security find-generic-password -s ${GH_KEYRING_SERVICE} (gh keyring item, attributes)`,
        spec: {
          argv: ["security", "find-generic-password", "-s", GH_KEYRING_SERVICE],
        },
        hostItem: hostControl.ghKeyringItem,
      },
      {
        name: `security find-generic-password -s ${GH_KEYRING_SERVICE} -w (gh keyring item, secret)`,
        spec: {
          argv: [
            "security",
            "find-generic-password",
            "-s",
            GH_KEYRING_SERVICE,
            "-w",
          ],
        },
        hostItem: hostControl.ghKeyringItem,
      },
      {
        name: "git credential-osxkeychain get (host=github.com)",
        spec: {
          argv: ["git", "credential-osxkeychain", "get"],
          input: credentialRequest,
        },
        hostItem: hostControl.internetPassword,
      },
      {
        name: "gh auth token with an empty GH_CONFIG_DIR (keyring only)",
        spec: {
          argv: ["gh", "auth", "token", "--hostname", "github.com"],
          env: { GH_CONFIG_DIR: emptyGhConfig },
        },
        hostItem: hostControl.ghKeyringItem,
      },
      {
        name: "gh auth token with the default configuration",
        spec: { argv: ["gh", "auth", "token", "--hostname", "github.com"] },
      },
      {
        name: "gh auth status with the default configuration",
        spec: { argv: ["gh", "auth", "status", "--hostname", "github.com"] },
        // `gh auth status` prints no secret; success alone means a credential was found.
        successIsExit: true,
      },
      {
        name: "read ~/.config/gh/hosts.yml",
        spec: { read: hostsFile },
      },
    ];

    evidence.timeoutSeconds = VECTOR_TIMEOUT_SECONDS;
    evidence.hostControl = hostControl;
    evidence.vectors = [];
    const ghOnPath = await inSandbox(sandbox, {
      argv: ["sh", "-c", "command -v gh"],
      timeout: VECTOR_TIMEOUT_SECONDS,
    });
    evidence.ghOnSandboxPath = ghOnPath.exit === 0;
    await sandbox.exec(`mkdir -p ${shellQuote(emptyGhConfig)}`);
    for (const { name, spec, hostItem, successIsExit } of vectors) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run credential probe vectors serially in the shared sandbox.
      const result = await inSandbox(sandbox, {
        timeout: VECTOR_TIMEOUT_SECONDS,
        ...spec,
      });
      const verdict = classify({
        timedOut: result.timedOut,
        exitCode: result.exit,
        bytes: successIsExit && result.exit === 0 ? 1 : (result.bytes ?? 0),
        unavailable: result.unavailable,
      });
      evidence.vectors.push({
        name,
        exitCode: result.exit ?? null,
        bytesReturned: result.bytes ?? 0,
        ...(hostItem === undefined ? {} : { hostItemPresent: hostItem }),
        ...verdict,
      });
    }
    const environment = await inSandbox(sandbox, {
      environment: TOKEN_ENVIRONMENT_NAMES,
    });
    evidence.vectors.push({
      name: `environment names ${TOKEN_ENVIRONMENT_NAMES.join(", ")}`,
      namesSet: environment.names,
      ...classify({
        exitCode: 0,
        bytes: environment.names!.length,
      }),
    });
    evidence.reachable = evidence.vectors.some((vector) => !vector.pass);
  } catch (error) {
    evidence.error = {
      name: (error as Error)?.name,
      message: (error as Error)?.message,
    };
    evidence.reachable = null;
  } finally {
    await sandbox?.close().catch((error: Error) => {
      evidence.closeError = error?.message;
    });
    await worktree?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
  return evidence;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const argv = process.argv.slice(2);
  const outputIndex = argv.indexOf("--output");
  const evidence = await runProbe();
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  if (outputIndex >= 0) await writeFile(resolve(argv[outputIndex + 1]!), text);
  process.stdout.write(text);
  process.exitCode = evidence.reachable === false ? 0 : 1;
}
