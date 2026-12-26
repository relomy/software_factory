// The `dotnet` shim every sandbox gets first on its PATH. MSBuild worker nodes bind a socket under /tmp, which ADR 0004
// denies to every sandbox but checks, so a multi-project restore, build or test hangs; and the profile allows network,
// which includes Unix sockets, so a sandboxed client could join a node started outside. The shim runs the MSBuild
// subcommands single-node, with no node reuse and no shared compiler server (`dotnet-shim.sh`). A file-based app is run
// without the two node flags. A file-based app and `dotnet test` get the sandbox's HOME as their macOS user home. No
// /tmp mount and no profile change. See docs/coordinator/sandbox-boundaries.md.
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Copies the shim into `<task cache>/dotnet/bin`, inside the already-writable cache directory, and returns that
// directory. Safe to repeat. Only the sandbox PATH names it: host-side commands never get it.
export function installDotnetShim(cacheDirectory: string) {
  const directory = join(cacheDirectory, "dotnet", "bin");
  mkdirSync(directory, { recursive: true });
  const shim = join(directory, "dotnet");
  copyFileSync(join(import.meta.dirname, "dotnet-shim.sh"), shim);
  chmodSync(shim, 0o755);
  return directory;
}
