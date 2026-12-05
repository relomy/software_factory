import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkHostInputs } from "./sandcastle-runner/host-input-checks.ts";

async function openInputs(root: string) {
  return checkHostInputs({
    runRepository: undefined,
    sourceRepositoryPath: root,
    codexHome: undefined,
    modelSelection: null,
    diagnosticsDirectory: join(root, "d"),
    cacheDirectory: join(root, "c"),
    runtimeDirectory: join(root, "r"),
    claudeSessionStorage: { hostProjectsDir: join(root, "p") },
  });
}

test("the XDG runtime directory is created owner-only under a permissive umask, on first open and on a reopen of a run that predates it", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-xdg-"));
  const previous = process.umask(0);
  try {
    await openInputs(root);
    const directory = join(root, "r", "xdg-runtime");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    // A run opened before this change has its runtime directory but not the new one.
    await rm(directory, { recursive: true });
    await openInputs(root);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    // A directory loosened since the last open is tightened again.
    await rm(directory, { recursive: true });
    await mkdir(directory, { mode: 0o777 });
    await openInputs(root);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
  } finally {
    process.umask(previous);
    await rm(root, { recursive: true, force: true });
  }
});
