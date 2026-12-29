// What `prune --clean-checkouts` may delete from one run's `repository/`: a tracked file whose bytes and mode the
// repository already holds in `HEAD`, and an ignored, untracked .NET `bin` or `obj` folder beside a project file.
// Private to `prune.ts`; it reads git and the disk and deletes nothing. Files are compared by hashing their bytes, never
// through `git status`, so no git setting, index flag or filter hides a difference or runs anything. Every doubt keeps.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isMissing } from "../missing-file.ts";
import { contains } from "../prune-storage.ts";
import {
  DEPENDENCY_NAMES,
  git,
  isGitEntry,
  readGit,
  removableByGit,
  repositoryHold,
} from "./run-git.ts";

/** A tracked file the repository holds: its path below the checkout, its object, and whether it is executable. */
export interface HeldFile {
  path: string;
  oid: string;
  executable: boolean;
}

/** What one checkout may lose. `folders` and `tracked` (the folders of `HEAD`'s files) are absolute paths. */
export interface CheckoutContents {
  repository: string;
  folders: string[];
  files: HeldFile[];
  /** Regular files and links under `folders`, plus `files`. */
  deletable: number;
  /** The other files of the checkout, `.git` and `skip` not counted: they stay. */
  left: number;
  /** Folders of `HEAD`'s regular files, deepest first: one the deletions leave empty goes. */
  tracked: string[];
}

const PROJECT_FILE = /\.(cs|fs|vb)proj$/iu;
const ENV_FILE = /^\.env(\.|$)/iu;
const BUILD_FOLDERS = new Set(["bin", "obj"]);
// How much object content one `cat-file --batch` is asked for.
const BATCH_BYTES = 32 * 1024 * 1024;

// Spellings a case-insensitive, Unicode-normalising disk takes for one name.
const sameName = (path: string) => path.normalize("NFC").toLowerCase();

const lstatIfPresent = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return undefined;
    throw error;
  }
};

const blobHash = (oid: string, contents: Buffer) =>
  createHash(oid.length === 64 ? "sha256" : "sha1")
    .update(`blob ${contents.length}\0`)
    .update(contents)
    .digest("hex");

// Why the checkout is not its own, complete repository: only then does it hold the objects its files are compared with.
async function repositoryProblem(repository: string) {
  const own = await git(
    repository,
    "rev-parse",
    "--show-toplevel",
    "--git-common-dir",
  );
  const [top, common = ""] = own.stdout.split("\n");
  // Git names the common directory relative to where it was asked from, unless it is elsewhere.
  if (top !== repository || common !== ".git")
    return "it is not its own git repository";
  if (lstatSync(join(repository, ".git")).isSymbolicLink())
    return "its .git is a link";
  const objects = join(repository, ".git", "objects");
  if (lstatIfPresent(join(objects, "info", "alternates")))
    return "it borrows objects from another repository";
  const linked = [
    objects,
    ...readdirSync(objects, { recursive: true, encoding: "utf8" }).map((name) =>
      join(objects, name),
    ),
  ].find((path) => lstatSync(path).isSymbolicLink());
  return linked === undefined ? undefined : `its object store holds a link`;
}

// The `-z` entries of a listing as `[fields, path]`, the output untrimmed.
async function listed(repository: string, ...args: string[]) {
  const result = await git(repository, ...args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return {
        fields: entry.slice(0, tab).split(" "),
        path: entry.slice(tab + 1),
      };
    });
}

// Every entry of `HEAD`, a link and a submodule included.
const headEntries = async (repository: string) =>
  (await listed(repository, "ls-tree", "-r", "-z", "--full-tree", "HEAD")).map(
    ({ fields: [mode = "", , oid = ""], path }) => ({ mode, oid, path }),
  );

// The regular files of `HEAD` the index holds unchanged and unflagged: `H` is neither skip-worktree nor
// assume-unchanged.
async function unflagged(
  repository: string,
  head: Awaited<ReturnType<typeof headEntries>>,
): Promise<HeldFile[]> {
  const index = new Set(
    (await listed(repository, "ls-files", "-s", "-v", "-z")).map(
      ({ fields: [tag, mode, oid], path }) =>
        tag === "H" ? `${mode} ${oid} ${path}` : "",
    ),
  );
  return head.flatMap(({ mode, oid, path }) =>
    (mode === "100644" || mode === "100755") &&
    index.has(`${mode} ${oid} ${path}`)
      ? [{ path, oid, executable: mode === "100755" }]
      : [],
  );
}

/**
 * Whether `path` below `repository` is reached through plain folders only, none of them a repository of its own, every
 * name spelled as the disk spells it (a case-insensitive or Unicode-normalising disk opens other spellings). `names`
 * keeps the listing of each folder already asked for.
 */
export function reachable(
  repository: string,
  path: string,
  names: Map<string, Set<string>>,
) {
  let folder = repository;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    // Never `.git` itself, whatever a commit claims to track there. A name that was not UTF-8 reads as U+FFFD.
    if (part === ".." || isGitEntry(part) || part.includes("\uFFFD"))
      return false;
    let listing = names.get(folder);
    if (!listing) names.set(folder, (listing = new Set(readdirSync(folder))));
    if (!listing.has(part)) return false;
    folder = join(folder, part);
    if (index === parts.length - 1) break;
    if (!lstatIfPresent(folder)?.isDirectory()) return false;
    if (lstatIfPresent(join(folder, ".git"))) return false;
  }
  return true;
}

/** Whether the file on disk is still the object's bytes and mode, reached as above, with no second hard link. */
export function holdsFile(
  repository: string,
  file: HeldFile,
  names: Map<string, Set<string>>,
) {
  if (!reachable(repository, file.path, names)) return false;
  const path = join(repository, file.path);
  const stats = lstatIfPresent(path);
  if (!stats?.isFile() || stats.nlink !== 1) return false;
  if (Boolean(stats.mode & 0o100) !== file.executable) return false;
  return blobHash(file.oid, readFileSync(path)) === file.oid;
}

// The objects that are present and readable and whose content is what their name says, read in batches.
function readableObjects(repository: string, sizes: Map<string, number>) {
  const readable = new Set<string>();
  let batch: string[] = [];
  let bytes = 0;
  const read = () => {
    if (batch.length === 0) return;
    const output = readGit(repository, ["cat-file", "--batch"], {
      input: `${batch.join("\n")}\n`,
    });
    let at = 0;
    for (const oid of batch) {
      const end = output.indexOf("\n", at);
      const [, type, size] = output.toString("utf8", at, end).split(" ");
      at = end + 1;
      if (type === "missing") continue;
      const contents = output.subarray(at, at + Number(size));
      if (type === "blob" && blobHash(oid, contents) === oid) readable.add(oid);
      at += Number(size) + 1;
    }
    batch = [];
    bytes = 0;
  };
  for (const [oid, size] of sizes) {
    if (bytes + size > BATCH_BYTES) read();
    batch.push(oid);
    bytes += size;
  }
  read();
  return readable;
}

// A folder that has `HEAD` and `objects` may be a bare repository, whose commits can be held nowhere else; a `.env`
// file is kept wherever it lies.
function holdsBareRepositoryOrEnv(folder: string): boolean {
  const entries = readdirSync(folder, { withFileTypes: true });
  const names = new Set(entries.map((entry) => sameName(entry.name)));
  if (names.has("head") && names.has("objects")) return true;
  return entries.some((entry) =>
    entry.isDirectory()
      ? holdsBareRepositoryOrEnv(join(folder, entry.name))
      : ENV_FILE.test(entry.name),
  );
}

/**
 * Whether `folder` is build output git does not hold: ignored, nothing tracked beneath, no repository or `.env` file
 * inside, listable.
 */
export async function isBuildOutput(
  repository: string,
  folder: string,
  headPaths: string[],
) {
  const below = relative(repository, folder);
  // Also refuses a folder that has since become a link, or lies below one or below another repository.
  if (!reachable(repository, below, new Map())) return false;
  if (!lstatIfPresent(folder)?.isDirectory()) return false;
  const beside = readdirSync(join(folder, ".."), { withFileTypes: true });
  if (!beside.some((entry) => entry.isFile() && PROJECT_FILE.test(entry.name)))
    return false;
  // `removableByGit` asks the index; a path only `HEAD` still tracks is kept too.
  if (!(await removableByGit(repository, below))) return false;
  const prefix = `${sameName(below)}/`;
  if (headPaths.some((path) => sameName(path).startsWith(prefix))) return false;
  // `repositoryHold` first: it finds a folder that cannot be listed.
  if ((await repositoryHold(folder)) !== undefined) return false;
  return !holdsBareRepositoryOrEnv(folder);
}

// Walks the checkout for build output, and counts every file that is not git's own or below `skip`.
async function walk(repository: string, headPaths: string[], skip: string[]) {
  const folders: string[] = [];
  let files = 0;
  let built = 0;
  const visit = async (
    directory: string,
    inBuild: boolean,
    search: boolean,
  ) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (directory === repository && isGitEntry(entry.name)) continue;
      if (skip.some((skipped) => contains(skipped, path))) continue;
      if (!entry.isDirectory()) {
        files++;
        if (inBuild) built++;
        continue;
      }
      const searching = search && !DEPENDENCY_NAMES.has(entry.name);
      const output =
        searching &&
        !inBuild &&
        BUILD_FOLDERS.has(entry.name) &&
        // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time.
        (await isBuildOutput(repository, path, headPaths));
      if (output) folders.push(path);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one folder at a time.
      await visit(path, inBuild || output, searching);
    }
  };
  await visit(repository, false, true);
  return { folders, files, built };
}

/** The paths `HEAD` tracks, for `isBuildOutput`. */
export const headPathsOf = async (repository: string) =>
  (await headEntries(repository)).map((entry) => entry.path);

/**
 * What `repository` may lose, or why all of it stays (`hold`). `skip` are the paths another rule removes. A git call or a
 * read that fails throws; the caller keeps the checkout.
 */
export async function checkoutContents(
  repository: string,
  skip: string[],
): Promise<CheckoutContents | { hold: string }> {
  if (!lstatIfPresent(repository)?.isDirectory())
    return { hold: `${repository} is not a folder` };
  const problem = await repositoryProblem(repository);
  if (problem) return { hold: problem };
  const head = await headEntries(repository);
  const headPaths = head.map((entry) => entry.path);
  const { folders, files, built } = await walk(repository, headPaths, skip);
  const names = new Map<string, Set<string>>();
  // Ignore files stay: without them a later prune no longer sees what a cleaned checkout ignores.
  const candidates = (await unflagged(repository, head)).filter(
    (file) =>
      !/(^|\/)\.gitignore$/iu.test(file.path) &&
      !folders.some((folder) =>
        contains(folder, join(repository, file.path)),
      ) &&
      holdsFile(repository, file, names),
  );
  const readable = readableObjects(
    repository,
    new Map(
      candidates.map((file) => [
        file.oid,
        lstatSync(join(repository, file.path)).size,
      ]),
    ),
  );
  const held = candidates.filter((file) => readable.has(file.oid));
  const deletable = held.length + built;
  return {
    repository,
    folders,
    files: held,
    deletable,
    left: files - deletable,
    tracked: [
      ...new Set(
        headPaths.flatMap((path) =>
          path
            .split("/")
            .slice(0, -1)
            .map((_, index, parts) =>
              join(repository, ...parts.slice(0, index + 1)),
            ),
        ),
      ),
    ].sort((a, b) => b.length - a.length),
  };
}
