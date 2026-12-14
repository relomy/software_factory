import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isMissing } from "../coordinator/missing-file.ts";

try {
  const { workspace, group, run } = JSON.parse(
    readFileSync(process.argv[2], "utf8"),
  );
  if (
    !isAbsolute(workspace) ||
    !Number.isSafeInteger(group) ||
    group <= 1 ||
    !run ||
    !process.argv[3] ||
    run !== process.argv[3]
  )
    throw new Error("invalid record");
  let failed = false;
  try {
    lstatSync(workspace);
    console.error(`Run ${run}: workspace ${workspace} present`);
    failed = true;
  } catch (error) {
    if (isMissing(error))
      console.error(`Run ${run}: workspace ${workspace} absent`);
    else {
      console.error(
        `Run ${run}: workspace ${workspace} unknown: ${error.code}`,
      );
      failed = true;
    }
  }
  try {
    process.kill(-group, 0);
    console.error(`Run ${run}: group ${group} live`);
    failed = true;
  } catch (error) {
    if (error.code === "ESRCH")
      console.error(`Run ${run}: group ${group} absent`);
    else {
      console.error(`Run ${run}: group ${group} unknown: ${error.code}`);
      failed = true;
    }
  }
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`Cleanup verification unknown: ${error.message}`);
  process.exitCode = 1;
}
