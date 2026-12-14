// The sandbox read roots a writer credential file must stay outside. Private to `coordinator/writer-session.ts`,
// which re-exports `isSandboxReadable`.
import fs, { readdir, realpath } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { isMissing } from "../missing-file.ts";

// Sandcastle 0.14's Seatbelt system roots and host PATH discovery grant reads independently
// of Unix ownership. Include symlinked tool installations (including node_modules packages),
// conservatively covering their containing installation rather than only an executable.
async function sandboxReadRoots() {
  const roots = [
    "/bin",
    "/sbin",
    "/usr",
    "/System",
    "/Library",
    "/opt",
    "/private/etc",
    "/private/var/db",
    "/private/var/select",
    "/dev",
    tmpdir(),
  ];
  const developer = await realpath("/var/db/xcode_select_link").catch(
    () => null,
  );
  if (developer) roots.push(developer);
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (!entry.startsWith("/")) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
    const directory = await realpath(entry).catch(() => null);
    if (!directory) continue;
    roots.push(directory);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
    for (const name of await readdir(directory).catch(() => [])) {
      const path = resolve(directory, name);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
      const directoryEntry = await fs
        .lstat(path)
        .catch((error: NodeJS.ErrnoException) => {
          if (isMissing(error)) return null;
          throw error;
        });
      if (!directoryEntry?.isSymbolicLink()) continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
      const target = await realpath(path).catch(() => null);
      if (!target) continue;
      let installation = dirname(target);
      while (installation.split(sep).includes("node_modules"))
        installation = dirname(installation);
      roots.push(installation);
    }
  }
  return roots;
}

export async function isSandboxReadable(
  path: string,
  additionalRoots: string[],
) {
  for (const root of [
    ...(await sandboxReadRoots()),
    "/tmp",
    "/var/tmp",
    ...additionalRoots,
  ].filter(Boolean)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Check each canonical path until a readable root is found.
    const canonical = await realpath(resolve(root)).catch(() => resolve(root));
    if (
      canonical === sep ||
      path === canonical ||
      path.startsWith(canonical + sep)
    )
      return true;
  }
  return false;
}
