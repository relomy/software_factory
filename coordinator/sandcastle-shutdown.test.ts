// The patched Sandcastle signal handler (`coordinator/patches/`), against the real installed package. A frozen install
// that drops the patch, or a Sandcastle upgrade that replaces it, fails here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "../scripts/test-support/child-env.ts";
import { waitForFile } from "./file-barrier.ts";

const child = fileURLToPath(
  new URL("./sandcastle-shutdown-child.ts", import.meta.url),
);

async function signalled(signal: "SIGINT" | "SIGTERM", hold: boolean) {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-shutdown-"));
  const marker = join(root, "teardown");
  const proc = spawn(process.execPath, [child], {
    env: childEnv({
      ...process.env,
      TEARDOWN_MARKER: marker,
      HOLD_EXIT: hold ? "1" : "0",
    }),
    stdio: "ignore",
  });
  const closed = new Promise<number | null>((resolve) =>
    proc.on("close", resolve),
  );
  try {
    await waitForFile(`${marker}.ready`);
    proc.kill(signal);
    // Held: wait for the teardown's marker, which shows the handler ran, then the process must still be alive. Not
    // held: the process ends, and a loaded host may take long to show it, so the wait ends when the process does.
    if (hold) {
      await waitForFile(marker);
      const early =
        proc.exitCode === null && proc.signalCode === null
          ? ("alive" as const)
          : await closed;
      return { early, teardown: existsSync(marker) };
    }
    const early = await closed;
    return { early, teardown: existsSync(marker) };
  } finally {
    proc.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`without a coordinator claim Sandcastle's ${signal} handler runs its teardown and ends the process with status 1`, async () => {
    const { early, teardown } = await signalled(signal, false);
    assert.equal(early, 1);
    assert.equal(teardown, true);
  });

  test(`with a coordinator claim Sandcastle's ${signal} handler runs its teardown and leaves the exit to the coordinator`, async () => {
    const { early, teardown } = await signalled(signal, true);
    assert.equal(early, "alive");
    assert.equal(teardown, true);
  });
}
