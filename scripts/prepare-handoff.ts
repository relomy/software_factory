import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The parent never signals before this acknowledgment. Cancellation before
// release is delivered as a file, so no child can start in that interval.
export async function awaitRelease(
  workspace: string,
  interrupted: () => unknown,
) {
  writeFileSync(join(workspace, ".handoff-ready"), "");
  while (!existsSync(join(workspace, ".handoff-release"))) {
    if (interrupted() || existsSync(join(workspace, ".handoff-cancel")))
      return false;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll cancellation between delays before handing off the workspace.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !interrupted() && !existsSync(join(workspace, ".handoff-cancel"));
}
