// Credential-free, bounded counterexample to treating native close as tree-exit
// evidence. Run explicitly: node coordinator/termination-seatbelt-probe.ts.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createWorktree } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { acquireLease } from "./lease.ts";
import { gitChildEnv } from "./git-env.ts";

const directory = await mkdtemp(join(tmpdir(), "termination-probe-"));
let worktree;
let sandbox;
let child: number | undefined;
try {
  execFileSync("git", ["init", "--quiet", directory], { env: gitChildEnv() });
  execFileSync(
    "git",
    [
      "-C",
      directory,
      "-c",
      "user.name=Probe",
      "-c",
      "user.email=probe@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "probe",
    ],
    { env: gitChildEnv() }
  );
  worktree = await createWorktree({
    cwd: directory,
    branchStrategy: { type: "branch", branch: "probe" },
  });
  sandbox = await worktree.createSandbox({ sandbox: seatbelt() });
  let ready: (value?: unknown) => void;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  // Detached child has no inherited output pipes: parent close can finish while
  // the child lives. Both processes self-expire even if the probe is interrupted.
  const python =
    "import subprocess,time; p=subprocess.Popen(['python3','-c','import time; time.sleep(20)'],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); print(p.pid,flush=True); time.sleep(20)";
  const running = sandbox.exec(
    `python3 -c '${python.replaceAll("'", "'\\''")}'`,
    {
      onLine(line) {
        const pid = Number(String(line).trim());
        if (Number.isSafeInteger(pid) && pid > 1) {
          child = pid;
          ready();
        }
      },
    }
  );
  running.catch(() => {});
  await Promise.race([
    started,
    running.then(() => {
      throw new Error("Parent ended before child identity");
    }),
  ]);
  await sandbox.close();
  await running;
  process.kill(child!, 0);
  console.log(
    "Observed: native close returned and parent exec settled while detached child remained alive (20-second self-expiry)."
  );

  // A separate coordinator exits after retaining the lease; acquisition must
  // still fail in this process. No owner PID/status inference is involved.
  const program = `import { acquireLease, releaseLease } from ${JSON.stringify(new URL("./lease.ts", import.meta.url).href)}; import { retainExecutionLease } from ${JSON.stringify(new URL("./execution-cleanup.ts", import.meta.url).href)}; const lock = await acquireLease(process.argv[1], 'probe'); retainExecutionLease(lock, new Error('native child termination unconfirmed')); await releaseLease(lock, 'probe');`;
  const owner = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", program, directory],
    { encoding: "utf8", timeout: 5000 }
  );
  assert.equal(owner.status, 0, owner.stderr);
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/
  );
  console.log(
    "Observed: actual acquisition refused after retaining coordinator exited."
  );
} finally {
  if (child) {
    try {
      process.kill(child, "SIGKILL");
    } catch (error) {
      // oxlint-disable-next-line eslint/no-unsafe-finally -- Failure to terminate the probe child must fail the probe even after successful observations.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await sandbox?.close();
  await worktree?.close();
  await rm(directory, { recursive: true, force: true });
}
