// A leaf module: one atomic record save shared by the engine, abandonment, repair and Explore.
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

// One new owner-only temporary file renamed over the record: a failed save leaves the previous record intact and the
// temporary file removed. Nothing is synced to disk beyond what `rename` gives.
export async function saveRecordAtomically(
  path: string,
  contents: string
): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, contents, { mode: 0o600, flag: "wx" });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
