import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "factory-unit-tests-"));
const temporary = join(root, "tmp");
const home = join(root, "home");
mkdirSync(temporary);
mkdirSync(home);

try {
  const result = spawnSync(
    process.execPath,
    [process.env.npm_execpath, "run", "test:unit:inner"],
    {
      env: {
        ...process.env,
        HOME: home,
        TEMP: temporary,
        TMP: temporary,
        TMPDIR: temporary,
      },
      stdio: "inherit",
    }
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
